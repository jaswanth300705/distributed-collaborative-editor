/**
 * otEngine.test.js
 *
 * Tests the OT engine's core convergence property:
 *   Given two concurrent ops A and B both created against the same document,
 *   applying A then transform(B,A) must equal applying B then transform(A,B).
 *
 * This is the fundamental "diamond property" that any correct OT system must satisfy.
 *
 * Run with:  npm test  (from the server/ directory)
 */

import { transform, apply } from '../src/otEngine.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Diamond convergence check.
 * Both ops are created against `doc`.
 * Returns { left, right } – the two final strings (must be equal).
 */
function converge(doc, opA, opB) {
  const left  = apply(apply(doc, opA), transform(opB, opA));
  const right = apply(apply(doc, opB), transform(opA, opB));
  return { left, right };
}

function ins(position, text, extra = {}) {
  return { type: 'insert', position, text, authorId: 'a', ...extra };
}
function del(position, length, extra = {}) {
  return { type: 'delete', position, length, authorId: 'b', ...extra };
}

// ─── apply() ─────────────────────────────────────────────────────────────────

describe('apply()', () => {
  test('insert at start', () => {
    expect(apply('world', ins(0, 'hello '))).toBe('hello world');
  });

  test('insert at end', () => {
    expect(apply('hello', ins(5, '!'))).toBe('hello!');
  });

  test('insert in middle', () => {
    expect(apply('helo', ins(3, 'l'))).toBe('hello');
  });

  test('insert clamps when position > length', () => {
    expect(apply('hi', ins(99, '!'))).toBe('hi!');
  });

  test('delete from start', () => {
    expect(apply('hello world', del(0, 6))).toBe('world');
  });

  test('delete at end', () => {
    expect(apply('hello!', del(5, 1))).toBe('hello');
  });

  test('delete in middle', () => {
    expect(apply('helllo', del(3, 1))).toBe('hello');
  });

  test('delete clamps when length overruns', () => {
    expect(apply('hello', del(3, 99))).toBe('hel');
  });

  test('delete length 0 is a no-op', () => {
    expect(apply('hello', del(2, 0))).toBe('hello');
  });
});

// ─── Insert vs Insert ─────────────────────────────────────────────────────────

describe('transform: insert vs insert', () => {
  test('concurrent inserts at different positions converge', () => {
    const doc = 'ac';
    const A = ins(0, 'b');  // "bac"
    const B = ins(1, 'd');  // "adc"
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
    expect(left).toMatch(/b.*d|d.*b/);  // both characters present
  });

  test('concurrent inserts at same position converge (tiebreak by authorId)', () => {
    const doc = 'X';
    // 'a' < 'b' so author 'a' wins the left slot.
    const A = ins(0, 'AAA', { authorId: 'a' });
    const B = ins(0, 'BBB', { authorId: 'b' });
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
    expect(left).toBe('AAABBBx'.replace('x', 'X'));
  });

  test('insert before another insert shifts it right', () => {
    const t = transform(ins(3, 'XY'), ins(1, 'Z'));
    expect(t.position).toBe(4);  // shifted by len('Z') = 1
  });

  test('insert after another insert is unchanged', () => {
    const t = transform(ins(5, 'XY'), ins(8, 'Z'));
    expect(t.position).toBe(5);
  });
});

// ─── Insert vs Delete ─────────────────────────────────────────────────────────

describe('transform: insert vs delete', () => {
  test('insert after deleted region is shifted left', () => {
    // del removes chars 0-2, insert was at 5 → now at 3
    const t = transform(ins(5, 'X'), del(0, 2));
    expect(t.position).toBe(3);
  });

  test('insert before deleted region is unchanged', () => {
    const t = transform(ins(1, 'X'), del(5, 3));
    expect(t.position).toBe(1);
  });

  test('insert inside deleted region snaps to deletion start', () => {
    const t = transform(ins(3, 'X'), del(2, 4));
    expect(t.position).toBe(2);
  });

  test('convergence: concurrent insert+delete on same doc', () => {
    const doc = 'hello world';
    const A = ins(5, ',');          // insert comma after "hello"
    const B = del(6, 5);            // delete "world"
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
  });
});

// ─── Delete vs Insert ─────────────────────────────────────────────────────────

describe('transform: delete vs insert', () => {
  test('delete shifts right when insert is before range', () => {
    const t = transform(del(5, 3), ins(2, 'XX'));
    expect(t.position).toBe(7);  // shifted by len('XX') = 2
    expect(t.length).toBe(3);
  });

  test('delete extends when insert lands inside range', () => {
    const t = transform(del(2, 4), ins(4, 'YY'));
    expect(t.length).toBe(6);   // extended by len('YY') = 2
  });

  test('delete is unchanged when insert is after range', () => {
    const t = transform(del(2, 3), ins(10, 'Z'));
    expect(t.position).toBe(2);
    expect(t.length).toBe(3);
  });

  test('convergence: concurrent delete+insert', () => {
    const doc = 'abcdef';
    const A = del(1, 3);   // remove "bcd"
    const B = ins(2, 'XY');
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
  });
});

// ─── Delete vs Delete ─────────────────────────────────────────────────────────

describe('transform: delete vs delete', () => {
  test('op2 entirely before op1: op1 shifts left', () => {
    const t = transform(del(8, 2), del(2, 3));
    expect(t.position).toBe(5);
    expect(t.length).toBe(2);
  });

  test('op2 entirely after op1: op1 unchanged', () => {
    const t = transform(del(2, 3), del(8, 2));
    expect(t.position).toBe(2);
    expect(t.length).toBe(3);
  });

  test('op2 swallows op1: op1 becomes no-op', () => {
    const t = transform(del(3, 2), del(1, 8));
    expect(t.length).toBe(0);
  });

  test('op2 inside op1: op1 shrinks', () => {
    const t = transform(del(2, 6), del(3, 2));
    expect(t.position).toBe(2);
    expect(t.length).toBe(4);
  });

  test('op2 overlaps left of op1: op1 trimmed from left', () => {
    const t = transform(del(4, 4), del(2, 4));   // op2 covers 2-5, op1 covers 4-7
    expect(t.position).toBe(2);
    expect(t.length).toBe(2);
  });

  test('op2 overlaps right of op1: op1 trimmed from right', () => {
    const t = transform(del(2, 5), del(5, 4));   // op1 covers 2-6, op2 covers 5-8
    expect(t.position).toBe(2);
    expect(t.length).toBe(3);
  });

  test('convergence: two overlapping deletes', () => {
    const doc = 'abcdefgh';
    const A = del(1, 4);  // remove "bcde"
    const B = del(3, 3);  // remove "def"
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
  });

  test('convergence: identical deletes both applied', () => {
    const doc = 'hello world';
    const A = del(0, 5);
    const B = del(0, 5);
    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
  });
});

// ─── Convergence stress tests ─────────────────────────────────────────────────

describe('convergence: stress scenarios', () => {
  test('three concurrent ops all converge pairwise', () => {
    const doc = 'the cat sat on the mat';

    const A = ins(4, 'big ');
    const B = del(8, 3);     // remove "sat"
    const C = ins(18, 'blue ');

    // Simulate: apply A first, then transform B and C through A.
    const docA   = apply(doc, A);
    const B_A    = transform(B, A);
    const C_A    = transform(C, A);
    const docAB  = apply(docA, B_A);
    const docABC = apply(docAB, transform(C_A, B_A));

    // Simulate: apply B first, then A, then C.
    const docB   = apply(doc, B);
    const A_B    = transform(A, B);
    const C_B    = transform(C, B);
    const docBA  = apply(docB, A_B);
    const docBAC = apply(docBA, transform(C_B, A_B));

    expect(docABC).toBe(docBAC);
  });

  test('rapid sequential same-position inserts converge', () => {
    let doc = '';
    const ops = [
      ins(0, 'A', { authorId: 'u1' }),
      ins(0, 'B', { authorId: 'u2' }),
      ins(0, 'C', { authorId: 'u3' }),
    ];

    // All ops concurrent against the empty doc.
    const { left, right } = converge(doc, ops[0], ops[1]);
    expect(left).toBe(right);
  });

  test('interleaved inserts and deletes on a realistic doc', () => {
    const doc = 'function foo() { return 42; }';

    const A = del(17, 9);              // delete "return 42"
    const B = ins(17, 'return bar()'); // replace at same position

    const { left, right } = converge(doc, A, B);
    expect(left).toBe(right);
  });
});