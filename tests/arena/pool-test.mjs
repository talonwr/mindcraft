// The medium baseline's copies (loop.js, 2026-12-30), on made-up results:  node tests/arena/pool-test.mjs
// Runs loop.js's own paired(), covered(), makeExtra() and line readers, cut out of its source (loop.js starts a loop
// when imported), against an in-memory state.
import assert from 'assert';
import { readFileSync } from 'fs';
import { trialScore, NORTH } from './score.js';

const src = readFileSync(new URL('./loop.js', import.meta.url), 'utf8');
const fn = (name) => { const a = src.indexOf(`\nfunction ${name}(`); assert(a >= 0, name); return src.slice(a, src.indexOf('\n}\n', a) + 2); };
const line = (start) => { const a = src.indexOf(`\n${start}`); assert(a >= 0, start); return src.slice(a, src.indexOf('\n', a + 1)); };
const code = [line('const ownSrc'), line('const copyOf'), line('const srcOf'), line('const linesOf ='), line('const linesOfCopy'), line('const copiesOf'),
    line('const lineKey'), line('const classOf'), line('const workerOf'), line('const RETRY_STAGES'), line('const scored'), fn('paired'), fn('makeExtra'), fn('covered')].join('\n');

function lab(fights, S, RES, expected) {
    const env = { S, CFG: { workers: [{ name: 'w' }, { name: 'w2', scores_as: 'w' }] }, argv: { 'medium-baseline-fights': fights, 'medium-chunk': 25 }, readLines: (x) => RES[x] ?? [], localRes: (x) => x, LEGACY_WORKER: 'old', trialScore, NS: NORTH(),
        weight: () => 1, T975: () => 1.97, expectedKeys: () => expected, chunksOf: (ids) => [{ n: 0, ids, state: 'queued' }], writeBatch: () => {}, ledger: () => {}, log: () => {}, now: () => '' };
    return new Function(...Object.keys(env), `${code}\nreturn { paired, covered, linesOf, linesOfCopy };`)(...Object.values(env));
}

// ---- made-up fights -----------------------------------------------------------------------------------------------
let seed = 1; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const N = 278, ids = [...Array(N).keys()].map(i => `a|b|c|d|${i}`),
    p = ids.map(() => rnd() < 0.9 ? (rnd() < 0.5 ? 0.02 : 0.98) : rnd()), key = (id) => `${id}|s|0`; // most trials nearly decided: gives about the real medium's CI (+-0.031 at n 278)
const fight = (i) => { const won = rnd() < p[i]; return { trial_id: ids[i], seed: 's', repeat: 0, worker: 'w', outcome: won ? 'cleared' : 'died', survived: won, mobs: 4, kills: won ? 4 : Math.floor(rnd() * 3), health_left: won ? 20 * (0.5 + rnd() / 2) : 0, companion: 'none' }; };
const run = () => ids.map((_, i) => fight(i));

// 1. covered(): a best with its own medium (one fight a trial) gets two copies asked for, on each worker; candidates none
{
    const S = { batches: { best: { id: 'best', settings: {} } } }, RES = { best: run() };
    const L = lab(3, S, RES, ids.map(key));
    assert.equal(L.covered('best', 'medium', ['w'], 'g'), false);
    const made = S.batches.best.extras.map(x => S.batches[x]);
    assert.deepEqual(made.map(x => [x.copy, x.stages.medium.chunks[0].ids.length]), [[1, N], [2, N]]);
    L.covered('best', 'medium', ['w'], 'g'); assert.equal(S.batches.best.extras.length, 2, 'not asked twice while running');
    for (const x of made) { RES[x.id] = run(); x.status = 'extra-done'; x.stages.medium.chunks = [{ ids: [], state: 'done', merged: true }]; }
    assert.equal(L.covered('best', 'medium', ['w'], 'g'), true);
    assert.equal(L.linesOf('best').length, 3 * N);
    S.batches.cand = { id: 'cand', settings: {}, reuse: ['best'] };
    assert.equal(L.linesOf('cand').length, N, 'a batch reusing the best takes no copies');
    for (const stage of ['screen', 'full']) { const T = { batches: { best: { id: 'best', settings: {} } } }; lab(3, T, { best: run() }, ids.map(key)).covered('best', stage, ['w'], 'g'); assert.equal(T.batches.best.extras?.length ?? 0, 0, `${stage}: no copies`); }
    console.log('covered(): two copies of the medium per worker, none for screen / full, none taken by a reusing batch: ok');
}
// a worker that scores as another shares its baseline: nothing more is asked for, and its fights pair with the other's
{
    const S = { batches: { best: { id: 'best', settings: {}, extras: ['c1', 'c2'], }, c1: { copy: 1 }, c2: { copy: 2 }, cand: {} } }, RES = { best: run(), c1: run(), c2: run(), cand: run().map(l => ({ ...l, worker: 'w2' })) };
    const L = lab(3, S, RES, ids.map(key));
    assert.equal(L.covered('best', 'medium', ['w', 'w2'], 'g'), true); assert.equal(S.batches.best.extras.length, 2);
    assert.equal(L.paired('cand', 'best', new Set(['s'])).n, N);
    RES.cand = RES.cand.map(l => ({ ...l, worker: 'other' })); assert.equal(L.paired('cand', 'best', new Set(['s'])).n, 0);
    console.log('scores_as: one baseline for both workers, their fights pair: ok');
}
// 2. paired(): the best's three fights of a trial are averaged
{
    const S = { batches: { best: { id: 'best', extras: ['c1', 'c2'] }, c1: { copy: 1 }, c2: { copy: 2 }, cand: {} } };
    const f = (won) => ({ trial_id: ids[0], seed: 's', repeat: 0, worker: 'w', outcome: won ? 'cleared' : 'died', survived: won, mobs: 1, kills: won ? 1 : 0, health_left: won ? 20 : 0, companion: 'none' });
    const r = lab(3, S, { best: [f(true)], c1: [f(false)], c2: [f(false)], cand: [f(true)] }, []).paired('cand', 'best', new Set(['s']));
    assert(Math.abs(r.inc - 1 / 3) < 1e-3 && r.cand === 1 && Math.abs(r.mean - 2 / 3) < 1e-3, JSON.stringify(r));
    console.log(`paired(): baseline fights 1, 0, 0 -> ${r.inc}; candidate ${r.cand}; difference ${r.mean}: ok`);
}
// 3. no-op setups (same odds as the best, three at a time, as 1438 / 1439 / 1444) against 1 and against 3 fights a trial
{
    const RUNS = 1500, pass = (r, m = 0) => r.mean > m && r.wmean > m && r.ci[0] > -0.04;
    const out = {};
    for (const fights of [1, 3]) {
        seed = 7; const o = out[fights] = { pass: 0, big: 0, all: 0, p2: 0, sq: 0, n: 0, gains: [] };
        for (let k = 0; k < RUNS; k++) {
            const S = { batches: { best: { extras: fights === 3 ? ['c1', 'c2'] : [] }, c1: { copy: 1 }, c2: { copy: 2 }, x: {}, y: {}, z: {} } };
            const RES = { best: run(), c1: run(), c2: run(), x: run(), y: run(), z: run() }, L = lab(fights, S, RES, []);
            const rs = ['x', 'y', 'z'].map(c => L.paired(c, 'best', new Set(['s'])));
            for (const r of rs) { o.n++; o.pass += pass(r); o.big += r.mean >= 0.03; o.p2 += pass(r, 0.02); o.sq += r.mean ** 2; o.gains.push(r.mean); }
            o.all += rs.every(r => pass(r)); o.half = (o.half ?? 0) + (rs[0].ci[1] - rs[0].ci[0]) / 2 / RUNS;
        }
        const pc = (v, n) => (100 * v / n).toFixed(1) + '%';
        o.sd = Math.sqrt(o.sq / o.n); o.gains.sort((a, b) => a - b);
        console.log(`${fights} fight(s) a trial: CI half-width ${o.half.toFixed(3)}; no-op passes ${pc(o.pass, o.n)}; all three pass ${pc(o.all, RUNS)}; shows +0.03 or more ${pc(o.big, o.n)}; passes a +0.02 margin ${pc(o.p2, o.n)}; sd of its gain ${o.sd.toFixed(4)}; 90th percentile ${o.gains[Math.floor(o.n * 0.9)].toFixed(4)}`);
    }
    assert(out[3].sd < out[1].sd * 0.9 && out[3].big < out[1].big && out[3].all < out[1].all && out[3].p2 < out[1].p2);
    console.log('no-ops: smaller and rarer false gains with 3 fights: ok (at margin 0 a no-op still passes about as often: see medium-margin)');
}
