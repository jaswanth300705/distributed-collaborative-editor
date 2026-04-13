/**
 * otClient.test.js
 *
 * Tests the client-side OT state machine in otClient.js.
 *
 * The key scenarios:
 *   1. Local op applied optimistically → content updates immediately
 *   2. Server op from another user → transformed through pending ops, applied
 *   3. Server echoes our own op back → ack removes it from pending
 *   4. Interleaving: local op in flight while server op arrives
 *   5. diffToOps:   textarea diff → op list
 *   6. adjustCursor: cursor position updated after remote op
 *
 * Run with:  npm test  (from the client/ directory)
 */

import {
  createState,
  applyLocalOp,
  applyServerOp,
  confirmOp,
  diffToOps,
  adjustCursor,
  applyOp,
} from '../src/lib/otClient.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

let _opSeq = 0;
const op = (type, position, extra) => ({
  id: `op-${++_opSeq}`,
  type,
  position,
  authorId: 'server-user',
  revision: 0,
  ...extra,
});
const ins = (pos, text, extra) => op('insert', pos, { text, ...extra });
const del = (pos, length, extra) => op('delete', pos, { length, ...extra });

// ─── createState ──────────────────────────────────────────────────────────────

describe('createState()', () => {
  test('initialises with given content and revision', () => {
    const s = createState('hello', 3);
    expect(s.content).toBe('hello');
    expect(s.revision).toBe(3);
    expect(s.pendingOps).toEqual([]);
  });
});

// ─── applyLocalOp ─────────────────────────────────────────────────────────────

describe('applyLocalOp()', () => {
  test('insert applied optimistically', () => {
    const s = createState('helo', 0);
    const { state } = applyLocalOp(s, ins(3, 'l'));
    expect(state.content).toBe('hello');
  });

  test('delete applied optimistically', () => {
    const s = createState('helllo', 0);
    const { state } = applyLocalOp(s, del(3, 1));
    expect(state.content).toBe('hello');
  });

  test('op is added to pendingOps', () => {
    const s = createState('x', 0);
    const myOp = ins(0, 'A');
    const { state } = applyLocalOp(s, myOp);
    expect(state.pendingOps).toHaveLength(1);
    expect(state.pendingOps[0]).toMatchObject({ type: 'insert', text: 'A' });
  });

  test('op is tagged with current revision', () => {
    const s = createState('x', 5);
    const { opToSend } = applyLocalOp(s, ins(0, 'A'));
    expect(opToSend.revision).toBe(5);
  });

  test('original state is not mutated', () => {
    const s = createState('abc', 0);
    applyLocalOp(s, ins(0, 'X'));
    expect(s.content).toBe('abc');
    expect(s.pendingOps).toHaveLength(0);
  });

  test('two sequential local ops both in pendingOps', () => {
    let s = createState('', 0);
    ({ state: s } = applyLocalOp(s, ins(0, 'A')));
    ({ state: s } = applyLocalOp(s, ins(1, 'B')));
    expect(s.content).toBe('AB');
    expect(s.pendingOps).toHaveLength(2);
  });
});

// ─── applyServerOp ────────────────────────────────────────────────────────────

describe('applyServerOp() — no pending ops', () => {
  test('insert from server applied directly', () => {
    const s = createState('world', 1);
    const { state } = applyServerOp(s, ins(0, 'hello '));
    expect(state.content).toBe('hello world');
  });

  test('delete from server applied directly', () => {
    const s = createState('hello world', 1);
    const { state } = applyServerOp(s, del(5, 6));
    expect(state.content).toBe('hello');
  });
});

describe('applyServerOp() — with pending ops (OT transforms)', () => {
  test('server insert before pending insert shifts pending right', () => {
    // Local state: user typed 'Z' at position 0 (pending, not yet acked)
    // Server: another user inserted 'AB' at position 0
    // Expected: content = 'ABZ', pending op's position is now 2
    let s = createState('', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(0, 'Z'), id: 'local-1' }));

    const { state: s2 } = applyServerOp(s, ins(0, 'AB', { authorId: 'other' }));

    expect(s2.content).toBe('ABZ');
    // The pending op was re-transformed: it should now target position 2
    expect(s2.pendingOps[0].position).toBe(2);
  });

  test('server delete before pending insert shifts pending left', () => {
    // Doc: 'AABBC', local pending: insert 'X' at 4
    // Server: delete 'AA' (pos 0, len 2)
    // Expected: content = 'BBC X' → pending shifts to pos 2
    let s = createState('AABBC', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(4, 'X'), id: 'local-1' }));

    const { state: s2 } = applyServerOp(s, del(0, 2, { authorId: 'other' }));

    expect(s2.content).toBe('BBCX'); // server del + locally-applied ins still present
    expect(s2.pendingOps[0].position).toBe(2);
  });

  test('transformedOp returned correctly adjusts cursor expectations', () => {
    let s = createState('hello', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(5, '!'), id: 'local-1' }));

    // Server inserts at start — cursor adjustments use transformedOp
    const { transformedOp } = applyServerOp(s, ins(0, 'Say: ', { authorId: 'other' }));
    expect(transformedOp.position).toBe(0); // no pending ops before pos 0
    expect(transformedOp.text).toBe('Say: ');
  });

  test('multiple pending ops all re-transformed', () => {
    let s = createState('ab', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(2, 'c'), id: 'l1' }));
    ({ state: s } = applyLocalOp(s, { ...ins(3, 'd'), id: 'l2' }));
    expect(s.content).toBe('abcd');

    // Server inserts 'XY' at position 0
    const { state: s2 } = applyServerOp(s, ins(0, 'XY', { authorId: 'other' }));

    expect(s2.content).toBe('XYabcd');
    // Both pending ops should be shifted right by 2
    expect(s2.pendingOps[0].position).toBe(4);
    expect(s2.pendingOps[1].position).toBe(5);
  });
});

// ─── confirmOp ────────────────────────────────────────────────────────────────

describe('confirmOp()', () => {
  test('removes the matching pending op', () => {
    let s = createState('', 0);
    const myOp = { ...ins(0, 'A'), id: 'op-abc' };
    ({ state: s } = applyLocalOp(s, myOp));

    const s2 = confirmOp(s, 'op-abc', 1);
    expect(s2.pendingOps).toHaveLength(0);
    expect(s2.revision).toBe(1);
  });

  test('only removes the matching op, leaves others', () => {
    let s = createState('', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(0, 'A'), id: 'op-1' }));
    ({ state: s } = applyLocalOp(s, { ...ins(1, 'B'), id: 'op-2' }));

    const s2 = confirmOp(s, 'op-1', 1);
    expect(s2.pendingOps).toHaveLength(1);
    expect(s2.pendingOps[0].id).toBe('op-2');
  });

  test('unknown opId leaves state unchanged', () => {
    let s = createState('', 0);
    ({ state: s } = applyLocalOp(s, { ...ins(0, 'A'), id: 'op-1' }));

    const s2 = confirmOp(s, 'no-such-op', 99);
    expect(s2.pendingOps).toHaveLength(1);
  });
});

// ─── diffToOps ────────────────────────────────────────────────────────────────

describe('diffToOps()', () => {
  test('no change → empty array', () => {
    expect(diffToOps('hello', 'hello')).toEqual([]);
  });

  test('single char insert at end', () => {
    const ops = diffToOps('hello', 'hello!');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ type: 'insert', position: 5, text: '!' });
  });

  test('single char insert at start', () => {
    const ops = diffToOps('ello', 'hello');
    expect(ops[0]).toMatchObject({ type: 'insert', position: 0, text: 'h' });
  });

  test('single char insert in middle', () => {
    const ops = diffToOps('hllo', 'hello');
    expect(ops[0]).toMatchObject({ type: 'insert', position: 1, text: 'e' });
  });

  test('single char delete from end', () => {
    const ops = diffToOps('hello!', 'hello');
    expect(ops[0]).toMatchObject({ type: 'delete', position: 5, length: 1 });
  });

  test('multi-char delete', () => {
    const ops = diffToOps('hello world', 'hello');
    expect(ops[0]).toMatchObject({ type: 'delete', position: 5, length: 6 });
  });

  test('replace (delete + insert)', () => {
    const ops = diffToOps('cat', 'car');
    // Should produce a delete of 't' and insert of 'r' at position 2
    expect(ops).toHaveLength(2);
    const del = ops.find(o => o.type === 'delete');
    const ins = ops.find(o => o.type === 'insert');
    expect(del).toMatchObject({ position: 2, length: 1 });
    expect(ins).toMatchObject({ position: 2, text: 'r' });
  });

  test('full replacement', () => {
    const ops = diffToOps('abc', 'xyz');
    // common prefix = '', common suffix = '' → delete 3, insert 3
    const del = ops.find(o => o.type === 'delete');
    const ins = ops.find(o => o.type === 'insert');
    expect(del.length).toBe(3);
    expect(ins.text).toBe('xyz');
  });

  test('applying diffToOps reproduces newContent', () => {
    const cases = [
      ['hello world', 'hello there!'],
      ['', 'new content'],
      ['remove me', ''],
      ['abcdef', 'abXYZef'],
    ];
    for (const [old, expected] of cases) {
      let result = old;
      for (const op of diffToOps(old, expected)) {
        result = applyOp(result, op);
      }
      expect(result).toBe(expected);
    }
  });
});

// ─── adjustCursor ─────────────────────────────────────────────────────────────

describe('adjustCursor()', () => {
  test('insert before cursor shifts cursor right', () => {
    expect(adjustCursor(5, ins(2, 'XY'))).toBe(7);
  });

  test('insert at cursor shifts cursor right', () => {
    expect(adjustCursor(5, ins(5, 'XY'))).toBe(7);
  });

  test('insert after cursor is unchanged', () => {
    expect(adjustCursor(5, ins(8, 'XY'))).toBe(5);
  });

  test('delete entirely before cursor shifts left', () => {
    expect(adjustCursor(10, del(2, 4))).toBe(6);
  });

  test('delete spanning cursor snaps to delete start', () => {
    expect(adjustCursor(5, del(3, 5))).toBe(3);
  });

  test('delete after cursor is unchanged', () => {
    expect(adjustCursor(5, del(7, 3))).toBe(5);
  });

  test('cursor at 0 never goes negative', () => {
    expect(adjustCursor(0, del(0, 10))).toBe(0);
  });
});

// ─── End-to-end simulation ─────────────────────────────────────────────────────

describe('end-to-end: two clients converge', () => {
  /**
   * Simulate the classic "lost update" race:
   *   Server doc:   'ac'
   *   Client A types 'b' at pos 1  → sends op, pending ack
   *   Client B (us) types 'd' at pos 1 → pending ack
   *   Server applies A's op first → doc is 'abc', broadcasts it
   *   We receive A's broadcast while our own op is still pending
   *   We ack our own op → doc should be 'abdc' or 'adbc' (deterministic via authorId)
   */
  test('concurrent inserts at same position resolve deterministically', () => {
    let s = createState('ac', 0);

    // Our pending op: insert 'd' at position 1, revision 0
    const ourOp = { ...ins(1, 'd', { authorId: 'us' }), id: 'our-op', revision: 0 };
    ({ state: s } = applyLocalOp(s, ourOp));
    expect(s.content).toBe('adc'); // optimistic

    // Server broadcasts: another user inserted 'b' at position 1 (concurrent, revision 0)
    const theirOp = { ...ins(1, 'b', { authorId: 'them' }), id: 'their-op', revision: 1 };
    ({ state: s } = applyServerOp(s, theirOp));

    // 'them' < 'us' alphabetically → their insert goes to the left slot
    expect(s.content).toBe('abdc');

    // Server acks our op
    s = confirmOp(s, 'our-op', 2);
    expect(s.pendingOps).toHaveLength(0);
    expect(s.revision).toBe(2);
    // Content unchanged by ack — we already applied it optimistically
    expect(s.content).toBe('abdc');
  });

  test('delete received while local insert is in-flight', () => {
    // Doc: 'hello world'
    // We: type '!' at end (pending)
    // Server: another user deletes ' world' (positions 5-10)
    let s = createState('hello world', 0);

    const ourOp = { ...ins(11, '!', { authorId: 'us' }), id: 'our', revision: 0 };
    ({ state: s } = applyLocalOp(s, ourOp));
    expect(s.content).toBe('hello world!');

    const theirDel = del(5, 6, { authorId: 'them', revision: 1, id: 'theirs' });
    ({ state: s } = applyServerOp(s, theirDel));

    // After transforming our '!' through the delete, it should land right after 'hello'
    expect(s.content).toBe('hello!');

    s = confirmOp(s, 'our', 2);
    expect(s.content).toBe('hello!');
    expect(s.revision).toBe(2);
  });
});