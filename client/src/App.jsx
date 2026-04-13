import { useState } from 'react';
import Editor from './components/Editor.jsx';
import ClusterDashboard from './components/clusterDashboard.jsx';

const NODES = [
  { id: 1, label: 'Node 1 – port 3001', url: 'ws://localhost:3001/client' },
  { id: 2, label: 'Node 2 – port 3002', url: 'ws://localhost:3002/client' },
  { id: 3, label: 'Node 3 – port 3003', url: 'ws://localhost:3003/client' },
];

export default function App() {
  const [session, setSession] = useState(null);
  const [form, setForm] = useState({ nodeId: 1, docId: 'doc-1', name: '' });

  if (session) {
    return (
      <div style={styles.app}>
        <header style={styles.header}>
          <span style={styles.logo}>✦ DistEdit</span>
          <span style={styles.headerDoc}>
            <b>{session.docId}</b> via {NODES.find(n => n.id === session.nodeId)?.label}
          </span>
          <button style={styles.leaveBtn} onClick={() => setSession(null)}>Leave</button>
        </header>
        <div style={styles.editorArea}>
          <Editor
            nodeUrl={NODES.find(n => n.id === session.nodeId).url}
            docId={session.docId}
            clientName={session.name}
          />
        </div>
        <ClusterDashboard docId={session.docId} />
      </div>
    );
  }

  return (
    <div style={styles.landing}>
      <div style={styles.card}>
        <h1 style={styles.title}>✦ DistEdit</h1>
        <p style={styles.subtitle}>Distributed Collaborative Editor — Group 7</p>

        <label style={styles.label}>Your name</label>
        <input
          style={styles.input}
          placeholder="e.g. Alice"
          value={form.name}
          onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
        />

        <label style={styles.label}>Document ID</label>
        <input
          style={styles.input}
          placeholder="e.g. doc-1"
          value={form.docId}
          onChange={e => setForm(f => ({ ...f, docId: e.target.value }))}
        />

        <label style={styles.label}>Connect to node</label>
        <div style={styles.nodeGrid}>
          {NODES.map(n => (
            <button
              key={n.id}
              style={{
                ...styles.nodeBtn,
                ...(form.nodeId === n.id ? styles.nodeBtnActive : {}),
              }}
              onClick={() => setForm(f => ({ ...f, nodeId: n.id }))}
            >
              {n.label}
            </button>
          ))}
        </div>

        <button
          style={styles.joinBtn}
          disabled={!form.name.trim() || !form.docId.trim()}
          onClick={() => setSession({ ...form, name: form.name.trim() || 'Anonymous' })}
        >
          Join document →
        </button>

        <p style={styles.hint}>
          Open this page in multiple tabs, choose different nodes, and type simultaneously
          to see real-time collaborative editing with fault tolerance.
        </p>
      </div>
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const styles = {
  app: {
    display:       'flex',
    flexDirection: 'column',
    height:        '100vh',
    background:    '#13131e',
  },
  header: {
    display:     'flex',
    alignItems:  'center',
    gap:         '14px',
    padding:     '10px 20px',
    background:  '#1e1e2e',
    borderBottom:'1px solid #333',
  },
  logo:      { color: '#a78bfa', fontWeight: 700, fontSize: '16px' },
  headerDoc: { color: '#ccc', fontSize: '13px' },
  leaveBtn: {
    marginLeft:   'auto',
    padding:      '4px 14px',
    background:   'transparent',
    border:       '1px solid #555',
    borderRadius: '6px',
    color:        '#aaa',
    cursor:       'pointer',
    fontSize:     '12px',
  },
  editorArea: { flex: 1, overflow: 'hidden' },

  // ── Landing ──
  landing: {
    display:        'flex',
    alignItems:     'center',
    justifyContent: 'center',
    minHeight:      '100vh',
    background:     '#13131e',
    padding:        '20px',
  },
  card: {
    background:   '#1e1e2e',
    border:       '1px solid #333',
    borderRadius: '12px',
    padding:      '36px 40px',
    width:        '100%',
    maxWidth:     '420px',
    display:      'flex',
    flexDirection:'column',
    gap:          '10px',
  },
  title: {
    margin: 0, color: '#a78bfa',
    fontSize: '26px', fontWeight: 700,
    fontFamily: '"Inter", sans-serif',
  },
  subtitle: { margin: 0, color: '#888', fontSize: '13px' },
  label:    { color: '#ccc', fontSize: '12px', fontWeight: 600, marginTop: '6px' },
  input: {
    padding:      '8px 12px',
    background:   '#13131e',
    border:       '1px solid #444',
    borderRadius: '6px',
    color:        '#e0e0f0',
    fontSize:     '14px',
    outline:      'none',
  },
  nodeGrid: {
    display:  'flex',
    flexDirection: 'column',
    gap:      '6px',
  },
  nodeBtn: {
    padding:      '8px 12px',
    background:   '#13131e',
    border:       '1px solid #444',
    borderRadius: '6px',
    color:        '#aaa',
    cursor:       'pointer',
    textAlign:    'left',
    fontSize:     '13px',
    transition:   'border-color 0.15s',
  },
  nodeBtnActive: {
    borderColor: '#a78bfa',
    color:       '#e0e0f0',
    background:  '#1a1a30',
  },
  joinBtn: {
    marginTop:    '8px',
    padding:      '10px',
    background:   '#a78bfa',
    border:       'none',
    borderRadius: '8px',
    color:        '#fff',
    fontWeight:   700,
    fontSize:     '14px',
    cursor:       'pointer',
  },
  hint: {
    marginTop: '12px',
    color:     '#666',
    fontSize:  '11px',
    lineHeight:'1.6',
  },
};