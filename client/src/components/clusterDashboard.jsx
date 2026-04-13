/**
 * ClusterDashboard.jsx
 *
 * Live cluster health panel with:
 *  - Per-node status (reachable / unreachable), peer connection states
 *  - Document revision sync check across all nodes
 *  - Chaos Mode: kill a node via POST /chaos/shutdown, watch the cluster react
 *  - Document browser: list all docs known to the cluster
 */

import { useEffect, useState, useRef } from 'react';

const NODES = [
  { id: 1, httpUrl: 'http://localhost:3001' },
  { id: 2, httpUrl: 'http://localhost:3002' },
  { id: 3, httpUrl: 'http://localhost:3003' },
];

const POLL_MS = 1_500;

// ─── Fetch helpers ─────────────────────────────────────────────────────────

async function fetchJson(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 1_200);
  try {
    const res  = await fetch(url, { signal: ctrl.signal, ...opts });
    const data = await res.json();
    clearTimeout(t);
    return { ok: true, data };
  } catch {
    clearTimeout(t);
    return { ok: false, data: null };
  }
}

async function pollNode(node) {
  const [health, docs] = await Promise.all([
    fetchJson(`${node.httpUrl}/health`),
    fetchJson(`${node.httpUrl}/docs`),
  ]);
  return {
    id:        node.id,
    reachable: health.ok,
    health:    health.data,
    docs:      docs.ok ? docs.data.docs : [],
  };
}

// ─── Component ─────────────────────────────────────────────────────────────

export default function ClusterDashboard({ docId = 'doc-1' }) {
  const [nodes,    setNodes]    = useState([]);
  const [tab,      setTab]      = useState('nodes'); // 'nodes' | 'docs'
  const [expanded, setExpanded] = useState(false);
  const [chaos,    setChaos]    = useState({}); // nodeId → 'killing' | 'dead'
  const timerRef = useRef(null);

  useEffect(() => {
    async function poll() {
      const results = await Promise.all(NODES.map(pollNode));
      setNodes(results);
      // If a 'killing' node becomes unreachable, mark it 'dead'
      setChaos(prev => {
        const next = { ...prev };
        for (const r of results) {
          if (next[r.id] === 'killing' && !r.reachable) next[r.id] = 'dead';
          if (next[r.id] === 'dead'    &&  r.reachable) delete next[r.id];
        }
        return next;
      });
    }

    poll();
    timerRef.current = setInterval(poll, POLL_MS);
    return () => clearInterval(timerRef.current);
  }, []);

  async function killNode(node) {
    setChaos(prev => ({ ...prev, [node.id]: 'killing' }));
    await fetchJson(`${node.httpUrl}/chaos/shutdown`, { method: 'POST' });
  }

  // Sync check: are all reachable nodes at the same revision for docId?
  const reachable  = nodes.filter(n => n.reachable);
  const revisions  = [...new Set(
    reachable.map(n => n.docs.find(d => d.docId === docId)?.revision).filter(r => r != null)
  )];
  const inSync = revisions.length <= 1;

  // All known documents across all nodes (deduplicated)
  const allDocs = new Map();
  for (const node of nodes) {
    for (const doc of node.docs) {
      if (!allDocs.has(doc.docId) || allDocs.get(doc.docId).revision < doc.revision) {
        allDocs.set(doc.docId, doc);
      }
    }
  }

  const upCount = reachable.length;
  const statusEmoji = upCount === 3 ? '🟢' : upCount >= 2 ? '🟡' : '🔴';

  return (
    <div style={s.container}>

      {/* ── Toggle button ── */}
      <button style={s.toggle} onClick={() => setExpanded(e => !e)}>
        <span>{statusEmoji}</span>
        <span>Cluster  <b>{upCount}/3</b> nodes up</span>
        {!inSync && <span style={s.warnBadge}>⚠ out of sync</span>}
        <span style={s.chevron}>{expanded ? '▲' : '▼'}</span>
      </button>

      {expanded && (
        <div style={s.panel}>

          {/* ── Tab bar ── */}
          <div style={s.tabs}>
            {['nodes', 'docs', 'chaos'].map(t => (
              <button key={t} style={{ ...s.tab, ...(tab === t ? s.tabActive : {}) }}
                onClick={() => setTab(t)}>
                { t === 'nodes' ? '🖥 Nodes' : t === 'docs' ? '📄 Docs' : '💥 Chaos' }
              </button>
            ))}
          </div>

          {/* ── Nodes tab ── */}
          {tab === 'nodes' && (
            <>
              <div style={{ ...s.syncBar, background: inSync ? '#0f2a0f' : '#2a0f0f', borderColor: inSync ? '#2d6a2d' : '#6a2d2d' }}>
                {inSync
                  ? `✓ All nodes in sync  (doc "${docId}" at rev ${revisions[0] ?? '–'})`
                  : `⚠ Revision mismatch for "${docId}":  ${revisions.join(' vs ')}`}
              </div>
              <div style={s.grid}>
                {nodes.map(node => (
                  <NodeCard key={node.id} node={node} docId={docId} />
                ))}
              </div>
            </>
          )}

          {/* ── Docs tab ── */}
          {tab === 'docs' && (
            <div style={s.docList}>
              {allDocs.size === 0
                ? <p style={s.emptyMsg}>No documents yet — join one to create it.</p>
                : [...allDocs.values()].map(doc => (
                  <div key={doc.docId} style={s.docRow}>
                    <span style={s.docId}>{doc.docId}</span>
                    <span style={s.docMeta}>rev {doc.revision}</span>
                    <span style={s.docMeta}>{doc.length} chars</span>
                    <span style={s.docMeta}>{doc.opCount} ops</span>
                  </div>
                ))
              }
            </div>
          )}

          {/* ── Chaos tab ── */}
          {tab === 'chaos' && (
            <div style={s.chaosPanel}>
              <p style={s.chaosNote}>
                Kill a node and watch the cluster keep working. The node will restart
                automatically if you used <code>npm run start:all</code> (concurrently
                does not auto-restart — rerun it manually to see recovery).
              </p>
              <div style={s.grid}>
                {NODES.map(node => {
                  const state  = chaos[node.id];
                  const info   = nodes.find(n => n.id === node.id);
                  const up     = info?.reachable;
                  const active = state === 'killing';
                  const dead   = state === 'dead' || !up;
                  return (
                    <div key={node.id} style={{ ...s.chaosCard, borderColor: dead ? '#7a2a2a' : '#2a5a3a' }}>
                      <span style={{ ...s.dot, background: dead ? '#f87171' : '#4ade80' }} />
                      <span style={s.cardTitle}>Node {node.id}</span>
                      <button
                        style={{
                          ...s.killBtn,
                          ...(dead || active ? s.killBtnDisabled : {}),
                        }}
                        disabled={dead || active}
                        onClick={() => killNode(node)}
                      >
                        {active ? 'Killing…' : dead ? 'DOWN' : '☠ Kill'}
                      </button>
                    </div>
                  );
                })}
              </div>
              {upCount < 2 && (
                <div style={s.quorumWarn}>
                  ⚠ Quorum lost — writes will time out until a node recovers.
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── NodeCard ──────────────────────────────────────────────────────────────

function NodeCard({ node, docId }) {
  const { health, docs, reachable } = node;
  const docInfo = docs.find(d => d.docId === docId);

  return (
    <div style={{ ...s.card, borderColor: reachable ? '#2a5a3a' : '#5a2a2a' }}>
      <div style={s.cardHeader}>
        <span style={{ ...s.dot, background: reachable ? '#4ade80' : '#f87171' }} />
        <span style={s.cardTitle}>Node {node.id}</span>
        <span style={s.cardPort}>:{3000 + node.id}</span>
      </div>

      {!reachable && <div style={s.downLabel}>UNREACHABLE</div>}

      {reachable && (
        <>
          <div style={s.statRow}>
            <span style={s.statKey}>rev</span>
            <span style={s.statVal}>{docInfo?.revision ?? '–'}</span>
          </div>
          <div style={s.statRow}>
            <span style={s.statKey}>chars</span>
            <span style={s.statVal}>{docInfo?.length ?? '–'}</span>
          </div>
          <div style={s.statRow}>
            <span style={s.statKey}>ops</span>
            <span style={s.statVal}>{docInfo?.opCount ?? '–'}</span>
          </div>

          <div style={s.peerHeader}>Peers</div>
          {Object.entries(health?.peers ?? {}).map(([peerId, status]) => (
            <div key={peerId} style={s.peerRow}>
              <span style={{
                ...s.peerDot,
                background: status === 'connected' ? '#4ade80' : status === 'failed' ? '#f87171' : '#facc15',
              }} />
              <span style={s.peerLabel}>N{peerId}</span>
              <span style={{ ...s.peerStatus, color: status === 'connected' ? '#4ade80' : status === 'failed' ? '#f87171' : '#facc15' }}>
                {status}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// ─── Styles ────────────────────────────────────────────────────────────────

const s = {
  container:   { position: 'fixed', bottom: 16, right: 16, zIndex: 1000, width: 340, fontFamily: '"Inter", sans-serif' },
  toggle:      { width: '100%', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', background: '#1e1e2e', border: '1px solid #333', borderRadius: 8, color: '#ccc', cursor: 'pointer', fontSize: 12, fontWeight: 600 },
  warnBadge:   { marginLeft: 4, background: '#3a2a00', color: '#facc15', padding: '1px 6px', borderRadius: 10, fontSize: 10, border: '1px solid #6a5000' },
  chevron:     { marginLeft: 'auto', fontSize: 10, color: '#666' },
  panel:       { marginTop: 4, background: '#1e1e2e', border: '1px solid #333', borderRadius: 8, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 },
  tabs:        { display: 'flex', gap: 4 },
  tab:         { flex: 1, padding: '5px 0', background: '#13131e', border: '1px solid #333', borderRadius: 6, color: '#777', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
  tabActive:   { background: '#2a2a4a', borderColor: '#a78bfa', color: '#e0e0f0' },
  syncBar:     { padding: '5px 10px', borderRadius: 6, border: '1px solid', fontSize: 10, color: '#ccc', fontFamily: 'monospace' },
  grid:        { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 },
  card:        { padding: 8, background: '#13131e', border: '1px solid', borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 3 },
  cardHeader:  { display: 'flex', alignItems: 'center', gap: 5, marginBottom: 3 },
  cardTitle:   { fontWeight: 700, fontSize: 12, color: '#e0e0f0' },
  cardPort:    { fontSize: 10, color: '#666', marginLeft: 'auto' },
  dot:         { width: 7, height: 7, borderRadius: '50%', flexShrink: 0 },
  downLabel:   { color: '#f87171', fontSize: 11, fontWeight: 700 },
  statRow:     { display: 'flex', justifyContent: 'space-between', fontSize: 10, gap: 4 },
  statKey:     { color: '#666' },
  statVal:     { color: '#aaa', fontFamily: 'monospace' },
  peerHeader:  { color: '#555', fontSize: 9, marginTop: 4, textTransform: 'uppercase', letterSpacing: 0.5 },
  peerRow:     { display: 'flex', alignItems: 'center', gap: 4, fontSize: 10 },
  peerDot:     { width: 6, height: 6, borderRadius: '50%', flexShrink: 0 },
  peerLabel:   { color: '#888', flex: 1 },
  peerStatus:  { fontFamily: 'monospace', fontSize: 9 },

  docList:     { display: 'flex', flexDirection: 'column', gap: 4 },
  emptyMsg:    { color: '#555', fontSize: 11, margin: 0, textAlign: 'center', padding: '12px 0' },
  docRow:      { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', background: '#13131e', borderRadius: 6, border: '1px solid #2a2a3a' },
  docId:       { flex: 1, color: '#a78bfa', fontSize: 12, fontFamily: 'monospace', fontWeight: 600 },
  docMeta:     { color: '#555', fontSize: 10, fontFamily: 'monospace' },

  chaosPanel:  { display: 'flex', flexDirection: 'column', gap: 8 },
  chaosNote:   { margin: 0, color: '#888', fontSize: 10, lineHeight: 1.5 },
  chaosCard:   { padding: '8px 10px', background: '#13131e', border: '1px solid', borderRadius: 6, display: 'flex', alignItems: 'center', gap: 6 },
  killBtn:     { marginLeft: 'auto', padding: '3px 8px', background: '#4a1a1a', border: '1px solid #7a3a3a', borderRadius: 4, color: '#f87171', cursor: 'pointer', fontSize: 10, fontWeight: 700 },
  killBtnDisabled: { opacity: 0.4, cursor: 'not-allowed' },
  quorumWarn:  { padding: '6px 10px', background: '#2a1a00', border: '1px solid #6a4000', borderRadius: 6, color: '#facc15', fontSize: 11 },
};