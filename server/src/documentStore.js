/**
 * documentStore.js — In-memory store for all documents.
 *
 * Each document entry holds:
 *   content   – the full text string at `revision`
 *   revision  – monotonically-increasing integer (starts at 0)
 *   opLog     – append-only list of every committed operation
 *
 * There is intentionally no persistence here; state lives only for
 * the lifetime of the process.  A production implementation would
 * write snapshots and the opLog to a durable store (SQLite, Postgres …).
 */

const INITIAL_CONTENT = '';

// Map<docId, DocumentEntry>
const _docs = new Map();

// ─── Internal helpers ─────────────────────────────────────────────────────────

function _getOrCreate(docId) {
  if (!_docs.has(docId)) {
    _docs.set(docId, {
      content:  INITIAL_CONTENT,
      revision: 0,
      opLog:    [],
    });
  }
  return _docs.get(docId);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/** Return the full document entry (content, revision, opLog). */
export function getDocument(docId) {
  return _getOrCreate(docId);
}

/**
 * Commit a (pre-applied) operation.
 *
 * @param {string} docId
 * @param {object} op         – the transformed, revision-stamped operation
 * @param {string} newContent – result of apply(currentContent, op)
 * @returns the updated document entry
 */
export function commitOp(docId, op, newContent) {
  const doc = _getOrCreate(docId);
  doc.content  = newContent;
  doc.revision = op.revision;
  doc.opLog.push(op);
  return doc;
}

/**
 * Return every operation whose revision is strictly greater than
 * `sinceRevision`.  Used for catch-up and client reconnection.
 */
export function getOpsSince(docId, sinceRevision) {
  return _getOrCreate(docId).opLog.filter(op => op.revision > sinceRevision);
}

/** Current revision number for a document. */
export function getRevision(docId) {
  return _getOrCreate(docId).revision;
}

/**
 * Overwrite the entire document state.
 * Used during node recovery (Phase 2 catch-up) to restore state
 * received from a healthy peer.
 */
export function restoreDocument(docId, content, revision, opLog) {
  _docs.set(docId, { content, revision, opLog: opLog ?? [] });
}

/** Return all known document IDs. */
export function allDocIds() {
  return [..._docs.keys()];
}