/**
 * server.js
 *
 * Runs one node in the three-node cluster.  Start three copies in parallel:
 *   NODE_ID=1 PORT=3001 node src/server.js
 *   NODE_ID=2 PORT=3002 node src/server.js
 *   NODE_ID=3 PORT=3003 node src/server.js
 *
 * WebSocket endpoints exposed on the same HTTP port:
 *   ws://host:PORT/client  – browser / editor connections
 *   ws://host:PORT/node    – inter-node replication channel
 */

import express      from 'express';
import cors         from 'cors';
import { createServer }              from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { v4 as uuid }               from 'uuid';

import {
  NODES, NODE_ID, PORT,
  HEARTBEAT_INTERVAL_MS, HEARTBEAT_MISS_LIMIT,
  QUORUM, QUORUM_TIMEOUT_MS, PEER_RECONNECT_MS,
} from './config.js';

import { transform, transformAgainstAll, apply } from './otEngine.js';
import * as store from './documentStore.js';

// ─── HTTP + WS servers ────────────────────────────────────────────────────────

const app = express();
app.use(cors());
app.use(express.json());

const http       = createServer(app);
const clientWss  = new WebSocketServer({ noServer: true }); // browsers
const nodeWss    = new WebSocketServer({ noServer: true }); // peer nodes

// Route incoming upgrades by path.
http.on('upgrade', (req, socket, head) => {
  if (req.url === '/node') {
    nodeWss.handleUpgrade(req, socket, head, ws => nodeWss.emit('connection', ws, req));
  } else {
    clientWss.handleUpgrade(req, socket, head, ws => clientWss.emit('connection', ws, req));
  }
});

// ─── Server state ─────────────────────────────────────────────────────────────

/**
 * clients  Map<clientId, { ws, docId, revision, cursorPos, name }>
 * peers    Map<nodeId,   { ws|null, status:'connecting'|'connected'|'failed', misses }>
 * pending  Map<opId,     { op, newContent, docId, clientWs, acks:Set, timer }>
 * opQueues Map<docId,    Array<fn>>   – serialise writes per document
 */
const clients      = new Map();
const peers        = new Map();
const pending      = new Map();
const opQueues     = new Map(); // per-doc serialisation queue

// nodeReady: false while this node is waiting for initial catchup from peers.
// Joins arriving before catchup completes are queued and processed when ready.
let   nodeReady    = false;
const pendingJoins = []; // [{clientId, ws, msg}]

function setNodeReady() {
  if (nodeReady) return;
  nodeReady = true;
  log('node is ready — processing queued joins');

  // Process any joins that arrived before catchup finished.
  for (const { clientId, ws, msg } of pendingJoins) {
    onClientJoin(clientId, ws, msg);
  }
  pendingJoins.length = 0;

  // Re-initialise clients that connected during the catchup window and
  // therefore received an empty init.  We push a fresh init to each of them
  // so they see the fully-recovered document without needing to reconnect.
  for (const [clientId, session] of clients) {
    const doc = store.getDocument(session.docId);
    log(`re-init client ${clientId} after catchup (doc ${session.docId} rev ${doc.revision})`);
    send(session.ws, { type: 'init', clientId, content: doc.content, revision: doc.revision });
  }
}

for (const node of NODES) {
  if (node.id !== NODE_ID) {
    peers.set(node.id, { ws: null, status: 'disconnected', misses: 0 });
  }
}

// ─── HTTP routes ──────────────────────────────────────────────────────────────

app.get('/health', (_req, res) => {
  const peerStatus = {};
  for (const [id, p] of peers) peerStatus[id] = p.status;
  res.json({ nodeId: NODE_ID, port: PORT, status: 'ok', peers: peerStatus });
});

// List all known documents on this node.
app.get('/docs', (_req, res) => {
  const docs = store.allDocIds().map(docId => {
    const doc = store.getDocument(docId);
    return { docId, revision: doc.revision, length: doc.content.length, opCount: doc.opLog.length };
  });
  res.json({ nodeId: NODE_ID, docs });
});

// Load the initial document snapshot (used by the client on first connect).
app.get('/doc/:docId', (req, res) => {
  const doc = store.getDocument(req.params.docId);
  res.json({ content: doc.content, revision: doc.revision, nodeId: NODE_ID });
});

// Chaos endpoint: controlled shutdown for demo/testing purposes.
// Only accepts requests from localhost.
app.post('/chaos/shutdown', (req, res) => {
  const ip = req.socket.remoteAddress;
  if (!ip.includes('127.0.0.1') && !ip.includes('::1') && !ip.includes('localhost')) {
    return res.status(403).json({ error: 'Chaos endpoints are localhost-only' });
  }
  res.json({ nodeId: NODE_ID, message: 'Shutting down in 200ms…' });
  setTimeout(() => process.exit(0), 200);
});

// ─── Client WebSocket ─────────────────────────────────────────────────────────

clientWss.on('connection', ws => {
  const clientId = uuid();
  log(`client connected  ${clientId}`);

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    handleClientMsg(clientId, ws, msg);
  });

  ws.on('close', () => {
    const session = clients.get(clientId);
    if (session) {
      broadcastToDoc(session.docId, { type: 'user-left', clientId }, clientId);
    }
    clients.delete(clientId);
    log(`client disconnected ${clientId}`);
  });
});

function handleClientMsg(clientId, ws, msg) {
  switch (msg.type) {
    case 'join':   return onClientJoin(clientId, ws, msg);
    case 'op':     return onClientOp(clientId, ws, msg);
    case 'cursor': return onClientCursor(clientId, ws, msg);
    default: log(`unknown client msg type: ${msg.type}`);
  }
}

// ── join ──────────────────────────────────────────────────────────────────────

function onClientJoin(clientId, ws, msg) {
  // If this node hasn't finished its startup catchup yet, hold the join until
  // we have a complete, up-to-date document state to send back.
  if (!nodeReady) {
    log(`queuing join from ${clientId} (node not ready yet)`);
    // Register the WS session so the client stays connected, but don't send
    // init yet.  We record only the bare minimum so we can send init later.
    clients.set(clientId, {
      ws,
      docId:     msg.docId,
      revision:  0,
      cursorPos: 0,
      name:      msg.name || `User-${clientId.slice(0, 4)}`,
    });
    pendingJoins.push({ clientId, ws, msg });
    return;
  }

  const { docId, name, lastRevision } = msg;

  clients.set(clientId, {
    ws,
    docId,
    revision: lastRevision ?? 0,
    cursorPos: 0,
    name: name || `User-${clientId.slice(0, 4)}`,
  });

  const doc = store.getDocument(docId);

  // Send the full document state.  The client always resets from this
  // authoritative snapshot, so there is no need to replay missed ops on top —
  // doing so would double-apply every op that is already baked into `content`.
  send(ws, { type: 'init', clientId, content: doc.content, revision: doc.revision });

  // Tell other clients in this doc that someone joined.
  broadcastToDoc(docId, {
    type: 'user-joined',
    clientId,
    name: clients.get(clientId).name,
  }, clientId);
}

// ── op ────────────────────────────────────────────────────────────────────────

function onClientOp(clientId, ws, msg) {
  const session = clients.get(clientId);
  if (!session) return;
  const { docId } = session;

  // Enqueue so that concurrent client ops on this doc are serialised.
  enqueueDocOp(docId, () => processClientOp(clientId, ws, msg.op, docId));
}

async function processClientOp(clientId, ws, rawOp, docId) {
  const doc = store.getDocument(docId);

  // ── Operational Transformation ────────────────────────────────────────────
  // Bring the client's op up to the server's current revision.
  const opsSinceClient = store.getOpsSince(docId, rawOp.revision ?? 0);
  let op = transformAgainstAll(
    { ...rawOp, authorId: clientId },
    opsSinceClient
  );

  // Stamp with server metadata.
  op = {
    ...op,
    id:        op.id ?? uuid(),
    docId,
    authorId:  clientId,
    authorName: clients.get(clientId)?.name ?? 'unknown',
    revision:  doc.revision + 1,
    timestamp: Date.now(),
  };

  // Validate the op against current content.
  let newContent;
  try {
    newContent = apply(doc.content, op);
  } catch (err) {
    log(`apply error: ${err.message}`);
    send(ws, { type: 'error', message: err.message, opId: op.id });
    return;
  }

  // ── Quorum protocol ───────────────────────────────────────────────────────
  const activePeers = activePeerList();

  if (activePeers.length === 0) {
    // Single-node mode (dev convenience): commit immediately.
    commitAndBroadcast(docId, op, newContent);
    send(ws, { type: 'ack', opId: op.id, revision: op.revision });
    return;
  }

  // Track which nodes have ACKed.
  const acks = new Set([NODE_ID]); // self-ACK

  const timer = setTimeout(() => {
    const p = pending.get(op.id);
    if (!p) return;
    pending.delete(op.id);

    if (acks.size >= QUORUM) {
      // Still reached quorum despite the timeout — commit.
      commitAndBroadcast(docId, op, newContent);
      if (ws.readyState === WebSocket.OPEN) {
        send(ws, { type: 'ack', opId: op.id, revision: op.revision });
      }
    } else {
      log(`quorum timeout for op ${op.id} (${acks.size}/${QUORUM})`);
      if (ws.readyState === WebSocket.OPEN) {
        send(ws, { type: 'error', message: 'Quorum not reached — please retry', opId: op.id });
      }
    }
  }, QUORUM_TIMEOUT_MS);

  pending.set(op.id, { op, newContent, docId, clientWs: ws, acks, timer });

  // Forward the transformed op to all connected peers.
  for (const { ws: peerWs } of activePeers) {
    send(peerWs, { type: 'op-forward', op, originNodeId: NODE_ID });
  }
}

// ── cursor ────────────────────────────────────────────────────────────────────

function onClientCursor(clientId, ws, msg) {
  const session = clients.get(clientId);
  if (!session) return;
  session.cursorPos = msg.position;
  broadcastToDoc(session.docId, {
    type: 'cursor',
    clientId,
    name: session.name,
    position: msg.position,
  }, clientId);
}

// ─── Inter-node WebSocket ─────────────────────────────────────────────────────

nodeWss.on('connection', (ws, req) => {
  log(`peer connected (inbound)`);

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    handleNodeMsg(ws, msg);
  });

  ws.on('close', () => {
    // Find and mark the peer that just dropped.
    for (const [id, p] of peers) {
      if (p.ws === ws) {
        p.ws     = null;
        p.status = 'disconnected';
        log(`peer ${id} disconnected (inbound close)`);
        break;
      }
    }
  });
});

function handleNodeMsg(ws, msg) {
  switch (msg.type) {
    case 'hello':          return onPeerHello(ws, msg);
    case 'heartbeat':      return onHeartbeat(ws, msg);
    case 'heartbeat-ack':  return onHeartbeatAck(msg);
    case 'op-forward':     return onOpForward(ws, msg);
    case 'op-ack':         return onOpAck(msg);
    case 'op-nack':        return onOpNack(msg);
    case 'rejoin':         return onRejoin(ws, msg);
    case 'catchup-request':  return onCatchupRequest(ws, msg);
    case 'catchup-response': return onCatchupResponse(msg);
    default: log(`unknown peer msg type: ${msg.type}`);
  }
}

// ── hello ─────────────────────────────────────────────────────────────────────

function onPeerHello(ws, msg) {
  const { nodeId } = msg;
  const peer = peers.get(nodeId);
  if (peer) {
    peer.ws     = ws;
    peer.status = 'connected';
    peer.misses = 0;
    log(`peer ${nodeId} identified (inbound)`);
  }
}

// ── heartbeat ─────────────────────────────────────────────────────────────────

function onHeartbeat(_ws, msg) {
  // Reflect an ACK back through the same connection the heartbeat arrived on.
  // Find the peer's outbound WS (we identify by nodeId).
  const peer = peers.get(msg.nodeId);
  if (peer?.ws) send(peer.ws, { type: 'heartbeat-ack', nodeId: NODE_ID });
}

function onHeartbeatAck(msg) {
  const peer = peers.get(msg.nodeId);
  if (peer) { peer.misses = 0; }
}

// ── op-forward: peer received our client's op ─────────────────────────────────

function onOpForward(ws, msg) {
  const { op } = msg;
  const docId  = op.docId;

  enqueueDocOp(docId, () => {
    const doc = store.getDocument(docId);

    // ── Dedup: skip if we already committed this exact op ────────────────────
    // This can happen if the same op is forwarded via two paths, or if a
    // recovering node re-sends ops we already have.
    if (doc.opLog.some(o => o.id === op.id)) {
      send(ws, { type: 'op-ack', opId: op.id, nodeId: NODE_ID });
      return;
    }

    // ── Transform against concurrent local ops ────────────────────────────────
    // op.revision is the NEW revision the originating node assigned (R+1).
    // We need all ops committed at revision >= R+1, i.e. ops with revision > R.
    // That is getOpsSince(docId, op.revision - 1).
    //
    // Using op.revision instead of op.revision-1 misses concurrent ops that
    // were committed at exactly op.revision on this peer — those ops are what
    // we must transform against to converge correctly.
    const concurrentOps = store.getOpsSince(docId, op.revision - 1);
    let transformedOp = op;
    if (concurrentOps.length > 0) {
      transformedOp = transformAgainstAll(op, concurrentOps);
    }
    // Stamp with our local next revision.
    transformedOp = { ...transformedOp, revision: doc.revision + 1 };

    let newContent;
    try {
      newContent = apply(doc.content, transformedOp);
    } catch (err) {
      log(`peer op apply error: ${err.message}`);
      send(ws, { type: 'op-nack', opId: op.id, nodeId: NODE_ID, reason: err.message });
      return;
    }

    // Commit locally and broadcast to our connected clients.
    store.commitOp(docId, transformedOp, newContent);
    broadcastToDoc(docId, { type: 'op', op: transformedOp }, null);

    // ACK back so the originating node can count towards quorum.
    send(ws, { type: 'op-ack', opId: op.id, nodeId: NODE_ID });
  });
}

// ── op-ack: a peer has stored our forwarded op ────────────────────────────────

function onOpAck(msg) {
  const p = pending.get(msg.opId);
  if (!p) return;

  p.acks.add(msg.nodeId);

  if (p.acks.size >= QUORUM) {
    clearTimeout(p.timer);
    pending.delete(msg.opId);

    commitAndBroadcast(p.docId, p.op, p.newContent);

    if (p.clientWs.readyState === WebSocket.OPEN) {
      send(p.clientWs, { type: 'ack', opId: p.op.id, revision: p.op.revision });
    }
  }
}

function onOpNack(msg) {
  log(`op NACK from node ${msg.nodeId}: ${msg.reason}`);
  // Could retry; for now just log.
}

// ─── Node recovery protocol ────────────────────────────────────────────────────

/**
 * A node that just restarted sends REJOIN with the revision it has for each
 * document.  The healthy node replies with every op since that revision.
 */
function onRejoin(ws, msg) {
  const { nodeId, docRevisions } = msg;  // docRevisions: { [docId]: revision }
  log(`peer ${nodeId} is rejoining`);

  const catchup = {};
  for (const [docId, sinceRev] of Object.entries(docRevisions ?? {})) {
    const doc = store.getDocument(docId);
    const ops = store.getOpsSince(docId, sinceRev);
    catchup[docId] = {
      ops,
      revision: doc.revision,
      // Send full content if we have no ops (e.g. the log was trimmed).
      content: ops.length === 0 ? doc.content : null,
    };
  }

  // Also send any documents the recovering node doesn't know about.
  for (const docId of store.allDocIds()) {
    if (!(docId in (docRevisions ?? {}))) {
      const doc = store.getDocument(docId);
      catchup[docId] = { ops: [], revision: doc.revision, content: doc.content };
    }
  }

  send(ws, { type: 'catchup-response', sourceNodeId: NODE_ID, catchup });
}

/**
 * A peer sent us a catch-up packet.  Replay the ops to bring us up-to-date,
 * then announce READY so the load-balancer (or clients) can start routing to us.
 */
function onCatchupResponse(msg) {
  const { catchup } = msg;
  let applied = 0;

  for (const [docId, { ops, revision, content }] of Object.entries(catchup)) {
    if (content !== null && ops.length === 0) {
      // Full state transfer.
      store.restoreDocument(docId, content, revision, []);
    } else {
      let doc = store.getDocument(docId);
      for (const op of ops) {
        const nc = apply(doc.content, op);
        store.commitOp(docId, op, nc);
        doc = store.getDocument(docId);
        applied++;
      }
    }
  }

  log(`catch-up complete — replayed ${applied} ops`);
  // Mark this node as ready and flush any queued client joins.
  setNodeReady();
  // Broadcast READY to all peers so they know this node is back.
  broadcastToPeers({ type: 'ready', nodeId: NODE_ID });
}

function onCatchupRequest(ws, msg) {
  const { docId, sinceRevision } = msg;
  const doc = store.getDocument(docId);
  const ops = store.getOpsSince(docId, sinceRevision);
  send(ws, {
    type: 'catchup-response',
    sourceNodeId: NODE_ID,
    catchup: {
      [docId]: { ops, revision: doc.revision, content: ops.length === 0 ? doc.content : null },
    },
  });
}

// ─── Peer connection management ───────────────────────────────────────────────

function connectToPeers() {
  for (const node of NODES) {
    if (node.id !== NODE_ID) connectToPeer(node);
  }
}

function connectToPeer(node) {
  if (peers.get(node.id)?.status === 'connected') return;

  const url = `ws://${node.host}:${node.port}/node`;
  let ws;

  try {
    ws = new WebSocket(url);
  } catch {
    setTimeout(() => connectToPeer(node), PEER_RECONNECT_MS);
    return;
  }

  ws.on('open', () => {
    log(`connected to peer ${node.id}`);
    const peer  = peers.get(node.id);
    peer.ws     = ws;
    peer.status = 'connected';
    peer.misses = 0;

    // Identify ourselves.
    send(ws, { type: 'hello', nodeId: NODE_ID });

    // Announce rejoin so healthy peers can send catch-up ops.
    const docRevisions = {};
    for (const docId of store.allDocIds()) {
      docRevisions[docId] = store.getRevision(docId);
    }
    send(ws, { type: 'rejoin', nodeId: NODE_ID, docRevisions });
  });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    handleNodeMsg(ws, msg);
  });

  ws.on('error', () => { /* will trigger 'close' */ });

  ws.on('close', () => {
    const peer = peers.get(node.id);
    if (peer) {
      peer.ws     = null;
      peer.status = 'disconnected';
    }
    log(`peer ${node.id} disconnected — retrying in ${PEER_RECONNECT_MS}ms`);
    setTimeout(() => connectToPeer(node), PEER_RECONNECT_MS);
  });
}

// ─── Heartbeat ────────────────────────────────────────────────────────────────

function startHeartbeat() {
  setInterval(() => {
    for (const [peerId, peer] of peers) {
      if (peer.status === 'failed') continue;

      if (peer.ws?.readyState === WebSocket.OPEN) {
        send(peer.ws, { type: 'heartbeat', nodeId: NODE_ID });
        peer.misses++;

        if (peer.misses >= HEARTBEAT_MISS_LIMIT) {
          log(`peer ${peerId} declared FAILED (${peer.misses} missed heartbeats)`);
          peer.status = 'failed';
          peer.ws     = null;
          // Pending ops that needed this peer's ACK will time out naturally.
        }
      } else if (peer.status === 'connected') {
        peer.status = 'disconnected';
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
}

// ─── Document op queue (per-doc serialisation) ───────────────────────────────

function enqueueDocOp(docId, fn) {
  if (!opQueues.has(docId)) opQueues.set(docId, []);
  const queue = opQueues.get(docId);
  queue.push(fn);
  if (queue.length === 1) drainQueue(docId);
}

async function drainQueue(docId) {
  const queue = opQueues.get(docId);
  while (queue.length > 0) {
    const fn = queue[0];
    try { await fn(); } catch (err) { log(`queue fn error: ${err.message}`); }
    queue.shift();
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function commitAndBroadcast(docId, op, newContent) {
  store.commitOp(docId, op, newContent);
  broadcastToDoc(docId, { type: 'op', op }, null);
}

function broadcastToDoc(docId, msg, excludeClientId) {
  const json = JSON.stringify(msg);
  for (const [cid, session] of clients) {
    if (session.docId === docId && cid !== excludeClientId) {
      if (session.ws.readyState === WebSocket.OPEN) session.ws.send(json);
    }
  }
}

function broadcastToPeers(msg) {
  const json = JSON.stringify(msg);
  for (const peer of peers.values()) {
    if (peer.ws?.readyState === WebSocket.OPEN) peer.ws.send(json);
  }
}

function activePeerList() {
  return [...peers.values()].filter(
    p => p.status === 'connected' && p.ws?.readyState === WebSocket.OPEN
  );
}

function send(ws, msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function log(msg) {
  console.log(`[Node ${NODE_ID}] ${msg}`);
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

http.listen(PORT, () => {
  log(`listening on port ${PORT}`);
  // Give the HTTP server a moment before dialling peers.
  setTimeout(() => {
    connectToPeers();
    startHeartbeat();
  }, 1_000);

  // Safety fallback: if no peer responds with a catchup within 5 s, mark this
  // node ready anyway.  This covers:
  //   • The very first node to start (no peers alive yet)
  //   • All peers being unreachable at startup (isolated development)
  // In those cases there is no prior state to recover, so empty is correct.
  setTimeout(() => {
    if (!nodeReady) {
      log('no catchup received within 5 s — marking node ready with local state');
      setNodeReady();
    }
  }, 5_000);
});