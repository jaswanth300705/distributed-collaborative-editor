import { useEffect, useRef, useReducer, useCallback, useState } from 'react';
import { v4 as uuid } from 'uuid';
import {
  createState, applyLocalOp, applyServerOp, confirmOp,
  diffToOps, adjustCursor,
} from '../lib/otClient.js';
import { createWsClient, WS_STATUS } from '../lib/wsClient.js';

// ─── All WS node URLs (used for rotation + switcher) ─────────────────────────

export const ALL_NODE_URLS = [
  'ws://localhost:3001/client',
  'ws://localhost:3002/client',
  'ws://localhost:3003/client',
];

function urlToLabel(url) {
  const port = url.match(/:(\d+)\//)?.[1];
  return port ? `Node ${parseInt(port) - 3000} :${port}` : url;
}

// ─── Reducer ──────────────────────────────────────────────────────────────────

const INIT       = 'INIT';
const SERVER_OP  = 'SERVER_OP';
const LOCAL_OPS  = 'LOCAL_OPS';   // batched — fixes double-char / backspace
const CONFIRM    = 'CONFIRM';
const CURSOR_UPDATE = 'CURSOR_UPDATE';
const USER_JOINED   = 'USER_JOINED';
const USER_LEFT     = 'USER_LEFT';
const SET_STATUS    = 'SET_STATUS';

function reducer(state, action) {
  switch (action.type) {

    case INIT:
      // Always reset to full server state — fixes cross-node sync.
      return {
        ...state,
        ot:       createState(action.content, action.revision),
        clientId: action.clientId,
        status:   WS_STATUS.CONNECTED,
        // Clear users/cursors on reconnect so stale entries don't linger.
        users:         {},
        remoteCursors: {},
      };

    // ── LOCAL_OPS: apply a batch of local ops atomically in one render ──────
    // This prevents the intermediate-state race that caused double-char loss
    // and broke backspace detection.
    case LOCAL_OPS: {
      let ot = state.ot;
      for (const op of action.ops) {
        ({ state: ot } = applyLocalOp(ot, op));
      }
      return { ...state, ot };
    }

    case SERVER_OP: {
      // Drop ops we authored — already applied optimistically via LOCAL_OPS.
      if (action.op.authorId === state.clientId) return state;

      const { state: newOt, transformedOp } = applyServerOp(state.ot, action.op);

      // Shift remote cursors past the incoming change.
      const remoteCursors = { ...state.remoteCursors };
      for (const [cid, cursor] of Object.entries(remoteCursors)) {
        if (cid !== state.clientId) {
          remoteCursors[cid] = {
            ...cursor,
            position: adjustCursor(cursor.position, transformedOp),
          };
        }
      }
      return { ...state, ot: newOt, remoteCursors };
    }

    case CONFIRM: {
      const newOt = confirmOp(state.ot, action.opId, action.revision);
      return { ...state, ot: newOt };
    }

    case CURSOR_UPDATE:
      if (action.clientId === state.clientId) return state;
      return {
        ...state,
        remoteCursors: {
          ...state.remoteCursors,
          [action.clientId]: { position: action.position, name: action.name },
        },
      };

    case USER_JOINED:
      return {
        ...state,
        users: { ...state.users, [action.clientId]: { name: action.name } },
      };

    case USER_LEFT: {
      const users = { ...state.users };
      const remoteCursors = { ...state.remoteCursors };
      delete users[action.clientId];
      delete remoteCursors[action.clientId];
      return { ...state, users, remoteCursors };
    }

    case SET_STATUS:
      return { ...state, status: action.status };

    default:
      return state;
  }
}

function initialState() {
  return {
    ot:            createState('', 0),
    clientId:      null,
    status:        WS_STATUS.CONNECTING,
    users:         {},
    remoteCursors: {},
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const STATUS_LABEL = {
  [WS_STATUS.CONNECTING]:   '⏳ Connecting…',
  [WS_STATUS.CONNECTED]:    '🟢 Connected',
  [WS_STATUS.RECONNECTING]: '🔄 Reconnecting…',
  [WS_STATUS.FAILED]:       '🔴 Disconnected',
};

const USER_COLOURS = ['#e05252','#e09a52','#b8bf3f','#52b86e','#5288e0','#9152e0','#e052b8'];
function colourForId(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff;
  return USER_COLOURS[h % USER_COLOURS.length];
}

// ─── Editor component ─────────────────────────────────────────────────────────

/**
 * Props
 *   nodeUrl     – initial WS node to connect to
 *   docId       – document ID
 *   clientName  – display name for this user
 */
export default function Editor({ nodeUrl, docId, clientName }) {
  const [state, dispatch]   = useReducer(reducer, null, initialState);
  const [activeUrl, setActiveUrl] = useState(nodeUrl);   // which node we're on now
  const [showSwitcher, setShowSwitcher] = useState(false);

  const wsRef          = useRef(null);
  const textareaRef    = useRef(null);
  const prevContent    = useRef('');   // last content the DIFF was computed from
  const cursorTimer    = useRef(null);

  // Always-fresh refs so stable callbacks can read latest state.
  const otRef       = useRef(state.ot);
  otRef.current     = state.ot;
  const clientIdRef = useRef(state.clientId);
  clientIdRef.current = state.clientId;

  // ── WebSocket lifecycle ────────────────────────────────────────────────────

  useEffect(() => {
    // When nodeUrl prop changes (user-triggered switch), reset active URL.
    setActiveUrl(nodeUrl);
  }, [nodeUrl]);

  useEffect(() => {
    const client = createWsClient({
      nodeUrl:     activeUrl,
      allNodeUrls: ALL_NODE_URLS,
      docId,
      clientName,
      getLastRevision: () => otRef.current.revision,
      onStatusChange:  (s) => dispatch({ type: SET_STATUS, status: s }),
      onNodeChange:    (url) => setActiveUrl(url),
      onMessage: (msg) => {
        switch (msg.type) {

          case 'init':
            // Full reset — always safe, even on cross-node reconnect.
            prevContent.current = msg.content;
            dispatch({ type: INIT, content: msg.content, revision: msg.revision, clientId: msg.clientId });
            break;

          case 'op':
            dispatch({ type: SERVER_OP, op: msg.op });
            break;

          case 'ack':
            dispatch({ type: CONFIRM, opId: msg.opId, revision: msg.revision });
            break;

          case 'cursor':
            dispatch({ type: CURSOR_UPDATE, clientId: msg.clientId, position: msg.position, name: msg.name });
            break;

          case 'user-joined':
            dispatch({ type: USER_JOINED, clientId: msg.clientId, name: msg.name });
            break;

          case 'user-left':
            dispatch({ type: USER_LEFT, clientId: msg.clientId });
            break;

          case 'error':
            console.warn('[OT] server error:', msg.message);
            break;
        }
      },
    });

    wsRef.current = client;
    return () => client.destroy();
  }, [activeUrl, docId, clientName]);

  // ── Sync textarea ← OT state (remote changes only) ────────────────────────
  //
  // This effect runs whenever state.ot.content changes.  We only update the
  // textarea when the content differs from what the user sees — i.e. a REMOTE
  // op arrived, not a local keystroke (local keystrokes set prevContent first).

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;

    const content = state.ot.content;
    if (ta.value === content) return; // local op already visible in textarea

    const selStart = ta.selectionStart;
    const selEnd   = ta.selectionEnd;
    ta.value = content;
    prevContent.current = content;   // keep baseline in sync with remote state
    ta.setSelectionRange(selStart, selEnd);
  }, [state.ot.content]);

  // ── Handle keystrokes ──────────────────────────────────────────────────────
  //
  // FIX for Issues 1 & 4:
  //   Old code set prevContent = newContent, then in the loop did
  //   prevContent = applyOp(prevContent, op) — applying the op on top of
  //   newContent, producing a WRONG baseline for the next diff.
  //
  //   Example: typing 'a' on empty doc:
  //     prevContent = 'a' (set above)
  //     op = insert 'a' at 0
  //     prevContent = applyOp('a', insert 0 'a') = 'aa'  ← BUG
  //     Next keystroke: diff('aa', 'aa') = []  → second 'a' lost
  //
  //   Fix: set prevContent = newContent ONCE after ops are computed,
  //   and dispatch all ops in a SINGLE LOCAL_OPS action so React applies
  //   them atomically (no intermediate render with wrong content).

  const handleInput = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;

    const oldContent = prevContent.current;
    const newContent = ta.value;
    if (oldContent === newContent) return;

    const rawOps = diffToOps(oldContent, newContent);
    if (rawOps.length === 0) return;

    // Tag each op with a unique id BEFORE updating prevContent.
    // Stamp the current document revision onto every op BEFORE sending.
    // Without this, the server falls back to revision 0 and transforms the
    // op against every historical op — shifting delete positions far past the
    // end of the string, making backspace a silent no-op.
    const currentRevision = otRef.current.revision;
    const ops = rawOps.map(o => ({ ...o, id: uuid(), revision: currentRevision }));

    // Update baseline to reflect what's now in the textarea.
    prevContent.current = newContent;

    // Apply all ops in ONE dispatch so the reducer transitions
    // from oldContent → newContent in a single render.
    dispatch({ type: LOCAL_OPS, ops });

    // Send each op to the server.
    for (const op of ops) {
      wsRef.current?.send({ type: 'op', op });
    }
  }, []);

  // ── Cursor reporting ───────────────────────────────────────────────────────

  const handleSelectionChange = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    clearTimeout(cursorTimer.current);
    cursorTimer.current = setTimeout(() => {
      wsRef.current?.send({ type: 'cursor', position: ta.selectionStart });
    }, 80);
  }, []);

  // ── Manual server switch ───────────────────────────────────────────────────

  const switchToNode = useCallback((url) => {
    setShowSwitcher(false);
    if (url === activeUrl) return;
    // Directly tell the live wsClient to switch — avoids a full React re-mount.
    wsRef.current?.switchTo(url);
  }, [activeUrl]);

  // ── Render ─────────────────────────────────────────────────────────────────

  const { ot, users, remoteCursors, status } = state;

  return (
    <div style={s.root}>

      {/* ── Status bar ── */}
      <div style={s.statusBar}>
        <span style={s.statusLabel}>{STATUS_LABEL[status]}</span>
        <span style={s.revLabel}>rev {ot.revision}</span>

        {/* ── Server switcher ── */}
        <div style={s.switcherWrap}>
          <button
            style={s.switcherBtn}
            title="Switch server node"
            onClick={() => setShowSwitcher(v => !v)}
          >
            ⇄ {urlToLabel(activeUrl)}
          </button>

          {showSwitcher && (
            <div style={s.switcherDropdown}>
              <div style={s.switcherTitle}>Switch to node</div>
              {ALL_NODE_URLS.map(url => (
                <button
                  key={url}
                  style={{
                    ...s.switcherOption,
                    ...(url === activeUrl ? s.switcherOptionActive : {}),
                  }}
                  onClick={() => switchToNode(url)}
                >
                  {url === activeUrl ? '✓ ' : ''}{urlToLabel(url)}
                  {url === activeUrl && <span style={s.currentTag}>current</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── Active users ── */}
      {Object.keys(users).length > 0 && (
        <div style={s.usersBar}>
          {Object.entries(users).map(([cid, u]) => (
            <span key={cid} style={{ ...s.userBadge, background: colourForId(cid) }}>
              {u.name}
            </span>
          ))}
        </div>
      )}

      {/* ── Textarea ── */}
      <div style={s.editorWrapper} onClick={() => setShowSwitcher(false)}>
        <textarea
          ref={textareaRef}
          defaultValue={ot.content}
          onInput={handleInput}
          onKeyUp={handleSelectionChange}
          onClick={handleSelectionChange}
          onSelect={handleSelectionChange}
          spellCheck={false}
          style={s.textarea}
          placeholder="Start typing…"
          disabled={status !== WS_STATUS.CONNECTED}
        />
      </div>

      {/* ── Remote cursors ── */}
      {Object.keys(remoteCursors).length > 0 && (
        <div style={s.cursorsBar}>
          {Object.entries(remoteCursors).map(([cid, c]) => (
            <span key={cid} style={{ ...s.cursorBadge, borderColor: colourForId(cid) }}>
              <span style={{ color: colourForId(cid) }}>●</span>{' '}
              {c.name} @ {c.position}
            </span>
          ))}
        </div>
      )}

      {/* ── Pending ops ── */}
      {ot.pendingOps.length > 0 && (
        <div style={s.pendingBar}>
          ↑ {ot.pendingOps.length} op{ot.pendingOps.length > 1 ? 's' : ''} pending server ack
        </div>
      )}
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const s = {
  root:        { display: 'flex', flexDirection: 'column', height: '100%', fontFamily: '"Inter","Segoe UI",sans-serif' },
  statusBar:   { display: 'flex', alignItems: 'center', gap: 10, padding: '6px 12px', background: '#1e1e2e', borderBottom: '1px solid #333', fontSize: 12, color: '#ccc', position: 'relative' },
  statusLabel: { fontWeight: 600 },
  revLabel:    { color: '#888' },

  // ── Server switcher ──
  switcherWrap:       { marginLeft: 'auto', position: 'relative' },
  switcherBtn:        { padding: '3px 10px', background: '#2a2a3e', border: '1px solid #444', borderRadius: 5, color: '#a78bfa', cursor: 'pointer', fontSize: 11, fontWeight: 600 },
  switcherDropdown:   { position: 'absolute', top: '110%', right: 0, background: '#1e1e2e', border: '1px solid #444', borderRadius: 8, padding: 6, minWidth: 170, zIndex: 100, boxShadow: '0 4px 16px rgba(0,0,0,0.4)' },
  switcherTitle:      { color: '#666', fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, padding: '4px 8px 2px' },
  switcherOption:     { display: 'flex', alignItems: 'center', width: '100%', padding: '6px 8px', background: 'transparent', border: 'none', borderRadius: 5, color: '#ccc', cursor: 'pointer', fontSize: 12, textAlign: 'left', gap: 4 },
  switcherOptionActive: { background: '#2a2a4a', color: '#a78bfa' },
  currentTag:         { marginLeft: 'auto', fontSize: 9, color: '#666', fontFamily: 'monospace' },

  usersBar:    { display: 'flex', gap: 6, padding: '4px 12px', background: '#181825', borderBottom: '1px solid #333' },
  userBadge:   { padding: '2px 8px', borderRadius: 10, color: '#fff', fontSize: 11, fontWeight: 600 },
  editorWrapper: { flex: 1, display: 'flex', overflow: 'hidden' },
  textarea:    { flex: 1, padding: '16px 20px', background: '#13131e', color: '#e0e0f0', border: 'none', outline: 'none', resize: 'none', fontSize: 14, lineHeight: 1.6, fontFamily: '"JetBrains Mono","Fira Code",monospace', tabSize: 2 },
  cursorsBar:  { display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px', background: '#181825', borderTop: '1px solid #333' },
  cursorBadge: { padding: '2px 8px', borderRadius: 4, border: '1px solid', fontSize: 11, color: '#ccc', fontFamily: 'monospace' },
  pendingBar:  { padding: '3px 12px', background: '#2a2510', color: '#aaa850', fontSize: 11, borderTop: '1px solid #3a3410' },
};