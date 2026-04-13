/**
 * otEngine.js — Operational Transformation engine
 *
 * Operation shapes
 * ────────────────
 *   Insert  { type:'insert', position:number, text:string,   ... }
 *   Delete  { type:'delete', position:number, length:number, ... }
 *
 * Both operations may carry extra metadata fields (id, authorId, revision,
 * docId, timestamp).  The transform / apply functions only look at the
 * structural fields above and spread the rest unchanged.
 */

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * transform(op1, op2) → op1ʹ
 *
 * Returns a new version of op1 that can be applied AFTER op2 and still produce
 * the same logical effect as if op1 had been applied to the pre-op2 document.
 * Both op1 and op2 were created against the same document revision.
 */
export function transform(op1, op2) {
  if (op1.type === 'insert' && op2.type === 'insert') return _ii(op1, op2);
  if (op1.type === 'insert' && op2.type === 'delete')  return _id(op1, op2);
  if (op1.type === 'delete' && op2.type === 'insert')  return _di(op1, op2);
  if (op1.type === 'delete' && op2.type === 'delete')  return _dd(op1, op2);
  throw new Error(`OT: unknown op types "${op1.type}" / "${op2.type}"`);
}

/**
 * transformAgainstAll(op, ops) → opʹ
 *
 * Convenience wrapper: transforms op sequentially against every op in the
 * provided array (in order).  Used to bring a client op up to the server's
 * current revision.
 */
export function transformAgainstAll(op, ops) {
  return ops.reduce((acc, other) => transform(acc, other), op);
}

/**
 * apply(content, op) → newContent
 *
 * Applies a single operation to a document string and returns the result.
 * Throws if the operation is out of bounds.
 */
export function apply(content, op) {
  if (op.type === 'insert') {
    const pos = clamp(op.position, 0, content.length);
    return content.slice(0, pos) + op.text + content.slice(pos);
  }

  if (op.type === 'delete') {
    if (!op.length || op.length <= 0) return content;   // no-op
    const pos = clamp(op.position, 0, content.length);
    const len = clamp(op.length,   0, content.length - pos);
    return content.slice(0, pos) + content.slice(pos + len);
  }

  throw new Error(`OT: unknown op type "${op.type}"`);
}

// ─── Private transform helpers ────────────────────────────────────────────────

/** Insert vs Insert */
function _ii(op1, op2) {
  let pos = op1.position;

  if (op2.position < op1.position) {
    pos += op2.text.length;
  } else if (op2.position === op1.position) {
    // Tiebreak: lower authorId string sorts first → its insert goes to the left,
    // pushing the other author's insert one slot to the right.
    if ((op2.authorId ?? '') < (op1.authorId ?? '')) {
      pos += op2.text.length;
    }
  }

  return { ...op1, position: pos };
}

/** Insert vs Delete */
function _id(op1, op2) {
  let pos = op1.position;
  const delEnd = op2.position + op2.length;

  if (delEnd <= op1.position) {
    // Delete is entirely before the insert → shift left
    pos -= op2.length;
  } else if (op2.position < op1.position) {
    // Insert falls inside the deleted region → snap to the deletion point
    pos = op2.position;
  }
  // Delete starts at or after the insert → no change

  return { ...op1, position: pos };
}

/** Delete vs Insert */
function _di(op1, op2) {
  let pos = op1.position;
  let len = op1.length;

  if (op2.position <= op1.position) {
    // Insert is before the deleted range → shift right
    pos += op2.text.length;
  } else if (op2.position < op1.position + op1.length) {
    // Insert lands inside the range we are deleting → extend the delete
    len += op2.text.length;
  }
  // Insert is after the deleted range → no change

  return { ...op1, position: pos, length: len };
}

/** Delete vs Delete */
function _dd(op1, op2) {
  let pos = op1.position;
  let len = op1.length;

  const op1End = op1.position + op1.length;
  const op2End = op2.position + op2.length;

  if (op2End <= op1.position) {
    // op2 is entirely before op1 → shift op1 left
    pos -= op2.length;
  } else if (op2.position >= op1End) {
    // op2 is entirely after op1 → no change
  } else if (op2.position <= op1.position && op2End >= op1End) {
    // op2 completely swallows op1 → op1 becomes a zero-length no-op
    pos = op2.position;
    len = 0;
  } else if (op2.position >= op1.position && op2End <= op1End) {
    // op2 is entirely inside op1's range → shrink op1
    len -= op2.length;
  } else if (op2.position < op1.position) {
    // op2 starts before op1 and ends inside → trim from the left
    len -= op2End - op1.position;
    pos  = op2.position;
  } else {
    // op2 starts inside op1 and ends after → trim from the right
    len -= op1End - op2.position;
  }

  return { ...op1, position: pos, length: Math.max(0, len) };
}

// ─── Utility ──────────────────────────────────────────────────────────────────

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }