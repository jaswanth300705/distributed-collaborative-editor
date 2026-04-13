# Distributed Collaborative Editor — Group 7

Real-time collaborative text editor with a 3-node active replication cluster,
quorum-based writes, OT conflict resolution, heartbeat fault detection, and
automatic node recovery. Built with Node.js + WebSockets (server) and React
(client).

---

## Architecture in a nutshell

```
Browser tabs             Server cluster (3 × Node.js)
───────────              ────────────────────────────
 Tab A ──WS──► Node 1 ◄──WS──► Node 2
                  │                │
                  └────────────────┘
                         │
                      Node 3
```

- **OT Engine** – every keystroke becomes an Insert or Delete op tagged with
  the document revision it was created against.  Concurrent ops are
  transformed before being applied so all nodes converge to the same state.
- **Active replication** – a write is committed only after ≥ 2 of 3 nodes ACK
  it (quorum = 2).  All three nodes keep a live copy; there is no passive
  standby.
- **Heartbeat** – nodes ping each other every second; 3 missed ACKs → peer
  declared FAILED.
- **Recovery** – a restarting node announces REJOIN, receives the missing op
  log from a healthy peer, replays it, then announces READY.

---

## Quick start

### 1 — Install dependencies

```bash
# Server
cd server
npm install

# Client
cd ../client
npm install
```

### 2 — Start all three server nodes

Open **three separate terminal windows**:

```bash
# Terminal 1
cd server
npm run start:1      # NODE_ID=1  PORT=3001

# Terminal 2
cd server
npm run start:2      # NODE_ID=2  PORT=3002

# Terminal 3
cd server
npm run start:3      # NODE_ID=3  PORT=3003
```

You should see each node print:
```
[Node X] listening on port 300X
[Node X] connected to peer Y
[Node X] connected to peer Z
```

### 3 — Start the React client

```bash
cd client
npm run dev          # http://localhost:5173
```

### 4 — Test collaboration

1. Open **http://localhost:5173** in two (or more) browser tabs.
2. In Tab A: enter a name, pick *Node 1*, join `doc-1`.
3. In Tab B: enter a different name, pick *Node 2* (or 3), join `doc-1`.
4. Type in either tab — changes appear in real time in the other.

### 5 — Test fault tolerance

1. Kill one of the three server terminals (Ctrl-C).
2. Keep typing in the browser — editing continues (quorum is still 2/2 from
   the two surviving nodes).
3. Restart the killed node (`npm run start:X`).
4. It will automatically catch up and rejoin the cluster.

---

## File layout

```
distributed-editor/
├── server/
│   ├── package.json
│   └── src/
│       ├── config.js          ← cluster topology & tuning constants
│       ├── otEngine.js        ← transform() and apply() — pure functions
│       ├── documentStore.js   ← in-memory doc store (content + op log)
│       └── server.js          ← HTTP + WS server, quorum, heartbeat, recovery
└── client/
    ├── package.json
    ├── vite.config.js
    ├── index.html
    └── src/
        ├── main.jsx
        ├── App.jsx            ← landing page / node selector
        ├── components/
        │   └── Editor.jsx     ← textarea editor + cursor display
        ├── tests/
        │   └── otClient.test.js  ← client OT state machine tests
        └── lib/
            ├── otClient.js    ← client-side OT state machine
            └── wsClient.js    ← WS connection manager with auto-reconnect
```

---

## Server HTTP routes

| Method | Path | Description |
|--------|------|-------------|
| GET | `/health` | Node status + peer connection states |
| GET | `/docs` | List all documents (id, revision, char count, op count) |
| GET | `/doc/:docId` | Full document content + revision |
| POST | `/chaos/shutdown` | Graceful self-shutdown (localhost only) — for Chaos Mode |

## Key message types

### Client → Server
| type     | payload                                  |
|----------|------------------------------------------|
| `join`   | `docId, name, lastRevision`              |
| `op`     | `op: { type, position, text/length, id, revision }` |
| `cursor` | `position`                               |

### Server → Client
| type          | payload                              |
|---------------|--------------------------------------|
| `init`        | `clientId, content, revision`        |
| `op`          | `op` (transformed, revision-stamped) |
| `ack`         | `opId, revision`                     |
| `cursor`      | `clientId, name, position`           |
| `user-joined` | `clientId, name`                     |
| `user-left`   | `clientId`                           |
| `error`       | `message, opId?`                     |

### Node ↔ Node (inter-cluster)
| type               | purpose                              |
|--------------------|--------------------------------------|
| `hello`            | identify on connect                  |
| `heartbeat`        | liveness ping                        |
| `heartbeat-ack`    | liveness pong                        |
| `op-forward`       | replicate a committed op to peers    |
| `op-ack`           | peer confirms receipt (counts toward quorum) |
| `rejoin`           | recovering node announces its state  |
| `catchup-response` | healthy peer sends missing ops       |
| `ready`            | recovering node is back online       |

---

## Known limitations (educational prototype)

- **Concurrent multi-primary writes**: if two nodes each receive an op from
  their own clients at the same millisecond against the same revision, the
  peer-side transform in `onOpForward` handles it by re-transforming against
  local ops — but a production system would use a total-order broadcast
  (Raft / Paxos) for strict serializability.
- **No persistence**: state is in-memory.  All documents are lost on server
  restart (the op log is used only for intra-session catch-up).
- **Single document type**: plain text only (insert / delete ops).