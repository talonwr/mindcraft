#!/usr/bin/env node
// Scores batches from their raw trial lines (results/<batch>/trials.jsonl) with Talon's north star
// (north-star.json). Nothing is re-run: change north-star.json and score again.
//
//   per trial   score 0..1 = kills*(kills/mobs) + red_survived*survived + companion_survived*companion survived
//               + health_left*(health/20) + speed*(1 - duration/time limit, cleared only); a 'zero' rule (golem hit by
//               RED, companion hit by RED) makes it 0. No companion: its weight is spread over the others in proportion.
//               An "invalid" fight is left out.
//   batch       difficulty-weighted mean over the trials it ran: weight = max(min_weight, 1 - the reference batch's
//               mean score on that trial) (1 when the reference has not run it).
//
//   node tests/arena/score.js --batch X [--vs reference] [--file trials.jsonl|exam.jsonl] [--json]
// --vs: paired comparison on the trial_ids both ran (each trial's mean over repeats; same seeds when both ran the
// same seed set): mean difference with a 95% CI (t), the weighted difference, and the trials that got worse.
// Locked file (harness_hash).

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { readTrials, SUITE } from './suite.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const NORTH = () => JSON.parse(readFileSync(path.join(here, 'north-star.json'), 'utf8'));

export function trialScore(r, ns = NORTH()) {
    if (r.outcome === 'invalid' || r.outcome === 'agent_left') return null;
    if ((ns.golem_hit === 'zero' && r.golem_hits > 0) || (ns.companion_hit_by_red === 'zero' && r.red_hits_on_companion > 0)) return 0;
    const parts = {
        kills: r.mobs ? Math.min(1, r.kills / r.mobs) : 0,
        red_survived: r.survived ? 1 : 0,
        companion_survived: r.companion === 'none' || r.companion_survived === null ? null : (r.companion_survived ? 1 : 0),
        health_left: Math.max(0, Math.min(1, (r.health_left ?? 0) / 20)),
        speed: r.outcome === 'cleared' ? Math.max(0, 1 - r.duration / (SUITE.time_limit_s * 1)) : 0,
    };
    let wsum = 0, sum = 0;
    for (const [k, v] of Object.entries(parts)) { const w = Number(ns[k] ?? 0); if (v === null || !w) continue; wsum += w; sum += w * v; }
    return wsum ? sum / wsum : 0; // dividing by the weights in play spreads an absent companion's weight in proportion
}

/** trial_id -> mean score over its repeats. */
export function trialScores(lines, ns = NORTH()) {
    const acc = new Map();
    for (const r of lines) { const s = trialScore(r, ns); if (s === null) continue; const a = acc.get(r.trial_id) ?? [0, 0]; a[0] += s; a[1]++; acc.set(r.trial_id, a); }
    return new Map([...acc].map(([k, [s, n]]) => [k, s / n]));
}

export function batchScore(batch, { file = 'trials.jsonl', ns = NORTH() } = {}) {
    const mine = trialScores(readTrials(batch, file), ns);
    const ref = trialScores(readTrials(ns.difficulty_weighting.reference_batch, 'trials.jsonl'), ns);
    const minw = ns.difficulty_weighting.min_weight;
    let sw = 0, s = 0;
    for (const [id, v] of mine) { const w = ref.has(id) ? Math.max(minw, 1 - ref.get(id)) : 1; sw += w; s += w * v; }
    return { batch, trials: mine.size, score: sw ? s / sw : null, unweighted: mine.size ? [...mine.values()].reduce((a, b) => a + b, 0) / mine.size : null, per_trial: mine, ref };
}

const T975 = (df) => df >= 120 ? 1.98 : df >= 60 ? 2.0 : df >= 30 ? 2.04 : df >= 20 ? 2.09 : df >= 10 ? 2.23 : df >= 5 ? 2.57 : df >= 2 ? 4.3 : 12.7;
export function compare(a, b, opts = {}) {
    const A = batchScore(a, opts), B = batchScore(b, opts);
    const ids = [...A.per_trial.keys()].filter(id => B.per_trial.has(id));
    const d = ids.map(id => A.per_trial.get(id) - B.per_trial.get(id));
    const n = d.length, mean = n ? d.reduce((x, y) => x + y, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : null;
    const half = sd !== null ? T975(n - 1) * sd / Math.sqrt(n) : null;
    const worse = ids.map((id, i) => ({ trial_id: id, a: A.per_trial.get(id), b: B.per_trial.get(id), diff: d[i] })).filter(x => x.diff < 0).sort((x, y) => x.diff - y.diff);
    return { a: A, b: B, paired: n, mean_diff: mean, ci95: half === null ? null : [mean - half, mean + half], regressions: worse };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined; };
    const batch = arg('batch'), vs = arg('vs'), file = arg('file') ?? 'trials.jsonl', json = process.argv.includes('--json');
    if (!batch) { console.error('usage: score.js --batch X [--vs Y] [--file trials.jsonl|exam.jsonl] [--json]'); process.exit(2); }
    const f3 = (v) => v === null || v === undefined ? '-' : v.toFixed(3);
    const A = batchScore(batch, { file });
    if (!vs) {
        if (json) console.log(JSON.stringify({ batch, trials: A.trials, score: A.score, unweighted: A.unweighted }));
        else console.log(`${batch}: score ${f3(A.score)} (difficulty-weighted; unweighted ${f3(A.unweighted)}) over ${A.trials} trials`);
    } else {
        const c = compare(batch, vs, { file });
        if (json) console.log(JSON.stringify({ batch, vs, score: c.a.score, vs_score: c.b.score, paired: c.paired, mean_diff: c.mean_diff, ci95: c.ci95, regressions: c.regressions }));
        else {
            console.log(`${batch}: ${f3(c.a.score)} over ${c.a.trials} trials   ${vs}: ${f3(c.b.score)} over ${c.b.trials}`);
            console.log(`paired on ${c.paired} trials: mean difference ${f3(c.mean_diff)}, 95% CI [${c.ci95 ? c.ci95.map(f3).join(', ') : '-'}]`);
            console.log(`worse on ${c.regressions.length}:`); for (const r of c.regressions.slice(0, 40)) console.log(`  ${r.trial_id}  ${f3(r.b)} -> ${f3(r.a)} (${f3(r.diff)})`);
        }
    }
}
