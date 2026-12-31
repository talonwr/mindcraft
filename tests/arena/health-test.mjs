// node tests/arena/health-test.mjs [probes.jsonl]
import assert from 'assert'; import { readFileSync } from 'fs';
import { advance, verdict, arenasAt, slow, trip } from './health.js';
let t = Date.parse('2026-01-01T00:00:00Z');
const P = (o = {}) => ({ at: new Date(t += 22000).toISOString(), idle: 50, pg: 30, free: 70, svc: 5, took: 5000, ...o }), go = (h, n, o) => { for (let i = 0; i < n; i++) h = advance(h, P(o)); return h; };
let h = go({}, 3); const ok = h.ok_at;
h = go(h, 3, { idle: 2 }); assert(!h.closed); h = go(h, 1); assert.equal(h.bad, 0);
const ok2 = h.ok_at; assert.notEqual(ok, ok2);
h = go(h, 4, { svc: 9000 }); assert(h.closed); assert.equal(h.ok_at, ok2);
let v = verdict(h, t); assert(!v.open && v.trip === h.closed_at && v.ok_at === ok2);
h = go(h, 6, { idle: 15 }); assert(h.closed, 'needs CPU to spare'); h = go(h, 3); assert(h.closed); h = go(h, 1); assert(!h.closed); assert(verdict(h, t).open);
h = go(h, 4, { free: 10 }); assert(h.closed); h = go(h, 70, { idle: 15 }); assert(!h.closed, 'after 20 min plain good reads do');
assert(!verdict(h, t + 200000).open); assert(!verdict(null).open); assert(slow(P({ idle: NaN })) && slow(P({ took: 60000 })));
assert.deepEqual([0, 1, 2, 9, undefined].map(s => arenasAt([40, 28, 19], s, 40)), [40, 28, 19, 19, 40]); assert.equal(arenasAt([40, 28, 19], 0, 30), 30); assert.equal(arenasAt(undefined, 0, 7), 7);
assert(verdict(null).stale && !verdict(h, t).stale); assert(!verdict(advance({}, P({ idle: 1 })), t).open, 'a good read first');
let st = { step: 0 }; st = trip(st, [40, 28, 19], 1e9); assert(st.step === 1 && !st.hold_until); st = trip(st, [40, 28, 19], 1e9 + 4e6); assert(st.step === 2 && !st.hold_until);
assert(trip(st, [40, 28, 19], 1e9 + 9e6).hold_until > 1e9 + 9e6); assert(trip({ step: 0, trips: [1e9, 1e9 + 1] }, [40, 28, 19], 1e9 + 2).hold_until);
if (process.argv[2]) { let g = {}, trips = 0, n = 0; for (const l of readFileSync(process.argv[2], 'utf8').trim().split('\n')) { const p = JSON.parse(l); p.took ??= 5000; const was = g.closed; g = advance(g, p); n++; if (g.closed && !was) trips++; } console.log(n, 'reads replayed,', trips, 'trips'); }
console.log('ok');
