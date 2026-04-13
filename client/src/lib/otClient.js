/**
 * otClient.js — client-side Operational Transformation state machine.
 *
 * This module mirrors the server's OT engine so the client can:
 *   1. Apply its own edits optimistically (before the server acks them).
 *   2. Correctly merge incoming server ops that arrived while local ops
 *      were still in flight.
 *
 * State held here:
 *   content     – the full text currently visible in the editor
 *   revision    – the latest server revision the client has confirmed
 *   pendingOps  – ops sent to the server but not yet acked, in send order
 */

// ─── OT helpers (must match the server's otEngine.js exactly) ─────────────────

function transform(op1, op2) {
  if (op1.type === 'insert' && op2.type === 'insert') return _ii(op1, op2);
  if (op1.type === 'insert' && op2.type === 'delete')  return _id(op1, op2);
  if (op1.type === 'delete' && op2.type === 'insert')  return _di(op1, op2);
  if (op1.type === 'delete' && op2.type === 'delete')  return _dd(op1, op2);
  throw new Error(`OT: unknown op types "${op1.type}" / "${op2.type}"`);
}

function _ii(op1, op2) {
  let pos = op1.position;
  if (op2.position < op1.position)       pos += op2.text.length;
  else if (op2.position === op1.position && (op2.authorId ?? '') < (op1.authorId ?? ''))
    pos += op2.text.length;
  return { ...op1, position: pos };
}
function _id(op1, op2) {
  let pos = op1.position;
  const dEnd = op2.position + op2.length;
  if (dEnd <= op1.position)        pos -= op2.length;
  else if (op2.position < op1.position) pos = op2.position;
  return { ...op1, position: pos };
}
function _di(op1, op2) {
  let pos = op1.position, len = op1.length;
  if (op2.position <= op1.position)                   pos += op2.text.length;
  else if (op2.position < op1.position + op1.length)  len += op2.text.length;
  return { ...op1, position: pos, length: len };
}
function _dd(op1, op2) {
  let pos = op1.position, len = op1.length;
  const op1E = op1.position + op1.length, op2E = op2.position + op2.length;
  if      (op2E <= op1.position)                    pos -= op2.length;
  else if (op2.position >= op1E)                    { /* no change */ }
  else if (op2.position <= op1.position && op2E >= op1E) { pos = op2.position; len = 0; }
  else if (op2.position >= op1.position && op2E <= op1E) len -= op2.length;
  else if (op2.position < op1.position)             { len -= op2E - op1.position; pos = op2.position; }
  else                                              len -= op1E - op2.position;
  return { ...op1, position: pos, length: Math.max(0, len) };
}

export function applyOp(content, op) {
  if (op.type === 'insert') {
    const p = Math.max(0, Math.min(op.position, content.length));
    return content.slice(0, p) + op.text + content.slice(p);
  }
  if (op.type === 'delete') {
    if (!op.length || op.length <= 0) return content;
    const p = Math.max(0, Math.min(op.position, content.length));
    const l = Math.max(0, Math.min(op.length, content.length - p));
    return content.slice(0, p) + content.slice(p + l);
  }
  throw new Error(`Unknown op type: ${op.type}`);
}

// ─── State factory ─────────────────────────────────────────────────────────────

/**
 * Create a fresh OT client state.
 * @param {string} content  – initial document content from the server
 * @param {number} revision – initial revision from the server
 */
export function createState(content, revision) {
  return { content, revision, pendingOps: [] };
}

// ─── Mutations ────────────────────────────────────────────────────────────────

/**
 * Record a local user op.
 *
 * Call this when the user types something.  The op is tagged with the current
 * revision so the server knows which baseline to transform against.
 *
 * Returns `{ state, opToSend }` — the op to send to the server.
 */
export function applyLocalOp(state, rawOp) {
  const op = { ...rawOp, revision: state.revision };

  const newContent = applyOp(state.content, op);

  return {
    state:    { ...state, content: newContent, pendingOps: [...state.pendingOps, op] },
    opToSend: op,
  };
}

/**
 * Handle an op broadcast from the server (authored by someone else, or the
 * confirmed version of one of our own ops echoed back to all clients).
 *
 * The standard "client-server OT" algorithm:
 *   1. Transform the server op against every pending (unacked) local op
 *      → gives us its position in our locally modified document.
 *   2. Apply the transformed op to our content.
 *   3. Re-transform each pending op against the server op
 *      → keeps them valid for when the server processes them.
 *
 * Returns the new state and the *transformed* op (useful for adjusting the
 * cursor position in the editor).
 */
export function applyServerOp(state, serverOp) {
  let incoming = serverOp;

  // Step 1 & 3: transform serverOp through pending ops, and update pendingOps.
  const newPending = [];
  for (const pending of state.pendingOps) {
    incoming = transform(incoming, pending);
    const updatedPending = transform(pending, serverOp);
    newPending.push(updatedPending);
  }

  // Step 2: apply to content.
  const newContent = applyOp(state.content, incoming);

  // Step 4: advance the revision to the server's latest committed revision.
  // Without this, the client's revision stays frozen at whatever it was when
  // it last got an ACK for its own op.  If the client later sends an op tagged
  // with that stale revision, the server calls getOpsSince(docId, staleRev)
  // and transforms against every op since then – shifting positions wildly and
  // causing "hello worlhello"-style corruption on remote clients.
  const newRevision = serverOp.revision != null && serverOp.revision > state.revision
    ? serverOp.revision
    : state.revision;

  return {
    state:         { ...state, content: newContent, pendingOps: newPending, revision: newRevision },
    transformedOp: incoming,
  };
}

/**
 * The server has confirmed one of our pending ops.
 * Remove it from the pending queue and advance our revision counter.
 */
export function confirmOp(state, opId, serverRevision) {
  // Remove the first pending op that matches the opId.
  const idx = state.pendingOps.findIndex(op => op.id === opId);
  const newPending = idx === -1
    ? state.pendingOps
    : [...state.pendingOps.slice(0, idx), ...state.pendingOps.slice(idx + 1)];

  return { ...state, revision: serverRevision, pendingOps: newPending };
}

// ─── Utility: compute op from textarea diff ───────────────────────────────────

/**
 * Given the old and new content strings, compute the minimal set of
 * operations (1 or 2) that turn `oldContent` into `newContent`.
 *
 * Works by finding the longest common prefix and suffix, then treating the
 * middle as a delete (if old has something there) + insert (if new has
 * something there).
 */
export function diffToOps(oldContent, newContent) {
  if (oldContent === newContent) return [];

  let start = 0;
  while (start < oldContent.length && start < newContent.length &&
         oldContent[start] === newContent[start]) start++;

  let oldEnd = oldContent.length;
  let newEnd = newContent.length;
  while (oldEnd > start && newEnd > start &&
         oldContent[oldEnd - 1] === newContent[newEnd - 1]) { oldEnd--; newEnd--; }

  const deletedLen   = oldEnd - start;
  const insertedText = newContent.slice(start, newEnd);

  const ops = [];
  if (deletedLen   > 0) ops.push({ type: 'delete', position: start, length: deletedLen });
  if (insertedText)     ops.push({ type: 'insert', position: start, text: insertedText });
  return ops;
}

/**
 * Adjust a cursor position (index into a string) after an operation has been
 * applied to the document.
 */
export function adjustCursor(cursor, op) {
  if (op.type === 'insert') {
    if (op.position <= cursor) return cursor + op.text.length;
  } else if (op.type === 'delete') {
    if (op.position + op.length <= cursor) return cursor - op.length;
    if (op.position < cursor)              return op.position;
  }
  return cursor;
}