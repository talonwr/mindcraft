#!/usr/bin/env node
// (lab) The lab's CLI (tests/arena/LAB.md): what the Tester, Tactician, Designer and lab manager reach through their MCP
// tools. Every command prints ONE JSON object on stdout; an error prints {"error": "..."} and exits 1.
// Reads the loop's state (results/loop/state.json, ledger.jsonl, events.jsonl, results/<batch>/trials.jsonl); its own
// state is results/loop/lab.json. Run from the lab checkout (the loop's): node tests/arena/lab.js <command> [--flags]
//
//   status | options | history [--last 30] | results --batch A [--vs B] [--by scenario|env|tier|companion|blocks] [--stage screen|medium|full]
//   start-test --slate <file|-> [--group G]             (Tester) queue a slate for ONE group: results/loop/slates/pending/slate-NNNN.json
//                                                       ("retest_best": true in the slate re-runs the group's best's full, first;
//                                                        "retest_best": ["screen", "medium"] its quick baselines on the current code)
//   bests                                               (Red) each group's best setup and its full-run score (read-only)
//   revert --group G --to <batch id|reference> --reason "..."   (Red / lab manager) the group's incumbent back to an earlier one (loop request)
// (groups, Talon 2026-12-22) every climb is per situation group (groups.json, loop.js): status, history, results,
// options, fights, replay, health and smoke take --group G (one group); status, history and options without it give a
// short per-group summary. A batch belongs to one group and is judged only on that group's trials.
//   smoke --worktree <dir> [--settings f] [--fights 10] [--trials id,id]   ~10 real fights on the primary, in its smoke checkout (smokebox.js)
//   submit --worktree <dir> --agent tactician|designer --summary "..."   (checks only; --base <ref> checks against another base than origin/combat-climb)
//   merge --worktree <dir> --agent <name> [--dry]       rebase onto origin/combat-climb, check again, push to combat-climb
//   reject --agent <name> --reason "..." | decline --agent <name> --reason "..."
//   health | pause --reason "..." | resume | wake-plan | mark-woken --agent <name> | events [--since <byte offset>] [--no-exam]
// LAB_RESULTS=<dir> reads / writes another results directory (tests).
// The held-out exam (loop.js exam jobs, exam.jsonl, exam-* events) shows only in health (the lab manager's): status,
// history, results and options never include it (examJob(), hideExam()).

import { spawnSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, renameSync, readdirSync, statSync, unlinkSync, openSync, readSync, writeSync, closeSync } from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { trials, seedOf, validateBatch, allOptions, loadOptions, withOptionDefaults, LOCKED, SUITE, GROUPS, groupNames, groupOf } from './suite.js';
import { trialScore, trialScores, NORTH } from './score.js';
import { smokeBox } from './smokebox.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '../..');
const RES = process.env.LAB_RESULTS ? path.resolve(process.env.LAB_RESULTS) : path.join(here, 'results');
const LOOP = path.join(RES, 'loop');
const STATE_FILE = path.join(LOOP, 'state.json'), LEDGER = path.join(LOOP, 'ledger.jsonl'), EVENTS = path.join(LOOP, 'events.jsonl');
const LAB_FILE = path.join(LOOP, 'lab.json'), STOP_FILE = path.join(LOOP, 'stop'), SLATES = path.join(LOOP, 'slates');
const LOOP_LOG = process.env.LAB_LOOP_LOG ?? path.join(os.homedir(), 'Library/Logs/red-arena-loop.log');
const SCREEN_SEED_SET = 'climb-screen-1', MEDIUM_SEED_SET = 'climb-medium-1', FULL_SEED_SET = 'reference';
const STAGES = ['screen', 'medium', 'full'];
const LEGACY_WORKER = 'mbp-boss'; // a line with no worker stamp was fought there (loop.js), never on today's primary
const BASE_BRANCH = 'combat-climb';
const NODE = process.env.LAB_NODE ?? '/opt/homebrew/opt/node@22/bin/node';
const SMOKE_WAIT_MIN = 25;
const AGENTS = ['tester', 'tactician', 'designer', 'lab-manager'];
const IDEAS = ['tactician', 'designer'];

// ---------------- plumbing ----------------
class LabError extends Error {}
const fail = (m) => { throw new LabError(m); };
const out = (o) => { process.stdout.write(JSON.stringify(o) + '\n'); };
const argv = { _: [] };
for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (!a.startsWith('--')) { argv._.push(a); continue; }
    const k = a.slice(2), v = process.argv[i + 1];
    if (v === undefined || (v.startsWith('--') && v !== '-')) argv[k] = true; else { argv[k] = v; i++; }
}
const need = (k) => (argv[k] === undefined || argv[k] === true) ? fail(`--${k} is required`) : String(argv[k]);
const now = () => new Date().toISOString();
const readJSON = (f, dflt) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return dflt; } };
const readLines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const writeAtomic = (f, s) => { mkdirSync(path.dirname(f), { recursive: true }); const t = `${f}.tmp.${process.pid}`; writeFileSync(t, s); renameSync(t, f); };
const STATE = () => { const s = readJSON(STATE_FILE, null); if (!s) fail(`no loop state at ${STATE_FILE}`); return s; };
const LAB = () => ({ wakes: {}, pieces: {}, smokes: {}, slates: { next: 1 }, ...readJSON(LAB_FILE, {}) });
const saveLab = (L) => writeAtomic(LAB_FILE, JSON.stringify(L, null, 1) + '\n');
// lab.json has several writers at once (a smoke runs for minutes while the other agent submits, merges or is rejected;
// 2026-12-26 a smoke that read lab.json before reaper's merge wrote it back after, and reaper showed "submitted" again).
// So no command saves a copy it read earlier: every change is updateLab(fn), a read-modify-write of a fresh read under
// a lock file (lab.json.lock, held for milliseconds; one older than 60 s or whose process is gone is taken over).
const LAB_LOCK = LAB_FILE + '.lock';
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withLabLock(fn) {
    mkdirSync(LOOP, { recursive: true });
    const t0 = Date.now();
    while (true) {
        try { const fd = openSync(LAB_LOCK, 'wx'); writeSync(fd, `${process.pid} ${now()}\n`); closeSync(fd); break; }
        catch (e) {
            if (e.code !== 'EEXIST') throw e;
            try {
                const pid = Number(readFileSync(LAB_LOCK, 'utf8').split(' ')[0]), age = Date.now() - statSync(LAB_LOCK).mtimeMs;
                let alive = true; try { process.kill(pid, 0); } catch (k) { alive = k.code === 'EPERM'; }
                if (!alive || age > 60000) { unlinkSync(LAB_LOCK); continue; }
            } catch {} // (released meanwhile)
            if (Date.now() - t0 > 30000) fail(`lab.json stayed locked for 30 s (${LAB_LOCK})`);
            sleepSync(25);
        }
    }
    try { return fn(); } finally { try { unlinkSync(LAB_LOCK); } catch {} }
}
const updateLab = (fn) => withLabLock(() => { const L = LAB(); const r = fn(L); saveLab(L); return r; });
const event = (o) => { mkdirSync(LOOP, { recursive: true }); appendFileSync(EVENTS, JSON.stringify({ at: now(), ...o }) + '\n'); };
const WORKERS = () => readJSON(path.join(here, 'workers.json'), { workers: [] });
const fullsOn = () => WORKERS().workers.filter(w => w.fulls && !w.disabled).map(w => w.name).join(', ') || 'no worker';
const logTime = (l) => { const t = Date.parse(String(l ?? '').slice(0, 20).replace(',', '')); return Number.isFinite(t) ? t : null; }; // the loop's log: "12/22/2026, 10:50:22 ..." (Phoenix, this Mac's zone)
const r4 = (x) => x === null || x === undefined || !Number.isFinite(x) ? null : +x.toFixed(4);
const getp = (o, p) => (Array.isArray(p) ? p : p.split('.')).reduce((x, k) => x?.[k], o);
const setp = (o, p, v) => { const k = p.split('.'); let x = o; for (const s of k.slice(0, -1)) x = x[s] ??= {}; x[k.at(-1)] = v; };

// ---------------- the loop's lines, paired machine for machine (as loop.js paired()) ----------------
const NS = NORTH();
const REF = NS.difficulty_weighting.reference_batch, MINW = NS.difficulty_weighting.min_weight;
const trialsFile = (b) => path.join(RES, b, 'trials.jsonl');
const classOf = (n) => WORKERS().workers.find(w => w.name === n)?.scores_as ?? n; // (as loop.js) a worker that shares another's baseline
const classes = new Map(), classed = (n) => { if (!classes.has(n)) classes.set(n, classOf(n)); return classes.get(n); };
const workerOf = (l) => classed(l.worker ?? LEGACY_WORKER) + ((l.time_scale ?? 1) === 1 ? '' : `@${l.time_scale}x`); // (2026-12-30) as loop.js: a sped-up fight never pairs with one at 1x
const lineKey = (l) => `${l.trial_id}|${l.seed}|${l.repeat}`;
let _ref = null;
const refScores = () => _ref ??= trialScores(readLines(trialsFile(REF)), NS);
const weight = (id) => refScores().has(id) ? Math.max(MINW, 1 - refScores().get(id)) : 1;
const T975 = (df) => df >= 120 ? 1.98 : df >= 60 ? 2.0 : df >= 30 ? 2.04 : df >= 20 ? 2.09 : df >= 10 ? 2.23 : df >= 5 ? 2.57 : df >= 2 ? 4.3 : 12.7;
const linesCache = new Map();
// a batch's lines: its own, its extras', and (groups) those of the batches it reuses (the same settings) and their extras
const ownSrc = (S, b) => [b, ...(S.batches[b]?.extras ?? [])];
const linesOf = (S, b) => { if (!linesCache.has(b)) linesCache.set(b, [...new Set([...ownSrc(S, b), ...(S.batches[b]?.reuse ?? []).flatMap(r => ownSrc(S, r))])].flatMap(x => readLines(trialsFile(x)))); return linesCache.get(b); };
// ---------------- (groups) ----------------
const groupArg = () => argv.group && argv.group !== true ? String(argv.group) : null;
const aboutOf = (g) => GROUPS.groups.find(x => x.group === g)?.about ?? null;
let _gids = null;
const groupIds = (g) => { _gids ??= new Map(); if (!_gids.has(g)) _gids.set(g, trials().map(t => t.trial_id).filter(id => groupOf(id) === g)); return _gids.get(g); };
function needGroup(S, g) {
    if (!S.groups) fail('the loop has no groups yet: it splits into them when it next starts');
    if (!S.groups[g]) fail(`no group ${g}: one of ${Object.keys(S.groups).join(', ')}`);
    return S.groups[g];
}
const groupNamesOf = (S) => S.groups ? Object.keys(S.groups) : [];
/** The batch's group (its own; an extra's or exam job's owner's), or null (a batch from before the groups). */
const groupOfBatch = (S, B) => !B ? null : B.group ?? B.xgroup ?? (B.extra_of ? S.batches[B.extra_of]?.group ?? null : null);
/** The incumbent a group's setups are judged against (none given: the overall one from before the groups). */
const incOf = (S, g) => g ? needGroup(S, g).incumbent : S.incumbent;
function seedSets(S, g = null) {
    const G = g ? needGroup(S, g) : null;
    const screen = new Set(((G ?? S).screen_ids ?? []).map(id => seedOf(SCREEN_SEED_SET, id, 0)));
    const medium = new Set(((G ?? S).medium_ids ?? []).map(id => seedOf(S.medium_seed_set ?? MEDIUM_SEED_SET, id, 0)));
    const ids = G ? (G.full_ids ?? groupIds(g)) : S.full_ids ?? trials().map(t => t.trial_id);
    const reps = S.test ? 1 : SUITE.repeats;
    const full = new Set(ids.flatMap(id => [...Array(reps).keys()].map(r => seedOf(FULL_SEED_SET, id, r))));
    return { screen, medium, full, full_ids: ids };
}
/** A batch's own mean score over a group's full trials (per trial mean over its full fights; weighted as everywhere). */
function fullScoreOf(S, b, g) {
    const { full } = seedSets(S, g), per = new Map();
    for (const l of linesOf(S, b)) { if (!full.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue; const a = per.get(l.trial_id) ?? [0, 0]; a[0] += s; a[1]++; per.set(l.trial_id, a); }
    const ids = [...per.keys()]; if (!ids.length) return { trials: 0, fights: 0, mean: null, weighted: null };
    const v = ids.map(id => per.get(id)[0] / per.get(id)[1]);
    let sw = 0, sws = 0; ids.forEach((id, i) => { const w = weight(id); sw += w; sws += w * v[i]; });
    return { trials: ids.length, fights: [...per.values()].reduce((n, a) => n + a[1], 0), mean: r4(v.reduce((a, x) => a + x, 0) / ids.length), weighted: r4(sws / sw) };
}
/** trial_id -> {a, b} mean scores over the machine-matched fights (a fight only against the other's same trial, seed, repeat on the same worker). */
function pairedTrials(S, a, b, seeds) {
    const inc = new Map();
    for (const l of linesOf(S, b)) {
        if (!seeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue;
        const k = `${lineKey(l)}|${workerOf(l)}`; if (!inc.has(k)) inc.set(k, []); inc.get(k).push(s);
    }
    const A = new Map(), B = new Map();
    for (const l of linesOf(S, a)) {
        if (!seeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue;
        const m = inc.get(`${lineKey(l)}|${workerOf(l)}`); if (!m) continue;
        const x = A.get(l.trial_id) ?? [0, 0], y = B.get(l.trial_id) ?? [0, 0];
        x[0] += s; x[1]++; y[0] += m.reduce((p, q) => p + q, 0) / m.length; y[1]++;
        A.set(l.trial_id, x); B.set(l.trial_id, y);
    }
    return new Map([...A.keys()].map(id => [id, { a: A.get(id)[0] / A.get(id)[1], b: B.get(id)[0] / B.get(id)[1] }]));
}
function summarize(pairs, ids) {
    const d = ids.map(id => pairs.get(id).a - pairs.get(id).b), n = d.length;
    if (!n) return { n: 0 };
    const mean = d.reduce((x, y) => x + y, 0) / n;
    const sd = n > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : 0, half = T975(n - 1) * sd / Math.sqrt(n);
    let sw = 0, swd = 0, sa = 0, sb = 0;
    ids.forEach((id, i) => { const w = weight(id); sw += w; swd += w * d[i]; sa += w * pairs.get(id).a; sb += w * pairs.get(id).b; });
    return { n, mean_diff: r4(mean), ci95: [r4(mean - half), r4(mean + half)], weighted_diff: r4(swd / sw), score: r4(sa / sw), vs_score: r4(sb / sw) };
}
const GROUP = { scenario: 0, tier: 1, env: 2, blocks: 3, companion: 4 };

// ---------------- batches: what moved, how it did ----------------
function optionList() { return allOptions({ examples: true }).map(o => ({ ...o, key: o.path.join('.') })); }
function movedIn(B, o) { const v = getp(B.settings, o.path); return v !== undefined && JSON.stringify(v) !== JSON.stringify(o.default); }
const realBatches = (S, g = null) => Object.values(S.batches).filter(B => !B.extra_of && !B.baseline && !B.rebaseline_of && B.settings && (!g || B.group === g));
// the exam is the lab manager's: its jobs and events stay out of everything the Tester reads
const examJob = (B) => !!B && (!!B.exam_of || B.xstage === 'exam' || !!B.status?.startsWith('exam-'));
const hideExam = (e) => !/^exam/.test(String(e.event ?? ''));
const incMedium = (S, g = null) => incOf(S, g).medium_batch ?? incOf(S, g).screen_batch; // loop.js incOf('medium', g)
const howOf = (B) => B.extra_of ? 'extra' : B.filler ? 'filler' : String(B.how ?? '').split(' ')[0] || null; // tester | filler | coordinate | random | baseline | extra
const screenDone = (B) => !!B.screen && !['screen-queued', 'screening'].includes(B.status);
function triedOf(S, o, g = null) {
    const moved = realBatches(S, g).filter(B => movedIn(B, o));
    const screened = moved.filter(screenDone), fulled = moved.filter(B => B.full);
    const bs = screened.sort((x, y) => (y.screen.wmean ?? -9) - (x.screen.wmean ?? -9))[0];
    const bf = fulled.sort((x, y) => (y.full.wmean ?? -9) - (x.full.wmean ?? -9))[0];
    return { batches: moved.length, screened: screened.length, fulls: fulled.length,
        best_screen: bs ? { batch: bs.id, weighted_diff: bs.screen.wmean, n: bs.screen.n, value: getp(bs.settings, o.path) } : null,
        best_full: bf ? { batch: bf.id, mean_diff: bf.full.mean, ci95: bf.full.ci, weighted_diff: bf.full.wmean, value: getp(bf.settings, o.path) } : null };
}
function pieceTried(S, L, piece) { // LAB.md: tried = an option of it moved in >= 3 screened batches or in >= 1 full
    const paths = new Set(L.pieces[piece]?.options ?? []);
    const os = optionList().filter(o => paths.has(o.key));
    return os.some(o => { const t = triedOf(S, o); return t.screened >= 3 || t.fulls >= 1; });
}

// ---------------- the loop's log: its view of the workers ----------------
function tailFile(f, bytes = 400000) {
    if (!existsSync(f)) return '';
    const size = statSync(f).size, start = Math.max(0, size - bytes), fd = openSync(f, 'r'), buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start); closeSync(fd);
    return buf.toString('utf8');
}
function loopWorkers() {
    const W = WORKERS(), log = tailFile(LOOP_LOG, 200000).split('\n');
    const last = [...log].reverse().find(l => / loop fights/.test(l)) ?? '';
    const closed = {}; const m = /closed (.*?)(?:; |$)/.exec(last); // the list ends at the next "; " (then "groups ..."; "incumbent ..." before the groups) or the line
    if (m && m[1] !== '-') for (const part of m[1].split(/, (?=[\w-]+ \()/)) { const x = /^([\w-]+) \((.*)\)$/.exec(part.trim()); if (x) closed[x[1]] = x[2]; }
    const running = {}; const r = /running (.*?)(?:; |$)/.exec(last);
    if (r && r[1] !== '-') for (const p of r[1].split(' ')) { const [w, what] = p.split(':'); if (what) running[w] = [...new Set(what.split(',').map(x => /\/exam#/.test(x) ? 'a lab-manager job' : x))].join(', '); }
    return { at: last.slice(0, 20).trim() || null, workers: W.workers.map(w => w.disabled ? { name: w.name, open: false, why: `disabled: ${w.why_disabled ?? ''}`.trim() }
        : { name: w.name, open: !closed[w.name], why: closed[w.name] ?? (running[w.name] ? `running ${running[w.name]}` : 'open'), arenas: w.arenas, time_scale: w.time_scale ?? W.time_scale }) };
}
function slatesPending() { const d = path.join(SLATES, 'pending'); return existsSync(d) ? readdirSync(d).filter(n => /^slate-\d+\.json$/.test(n)).sort() : []; }

// ---------------- commands ----------------
const C = {};

C.status = () => {
    const S = STATE(), L = LAB(), g = groupArg();
    if (g) needGroup(S, g);
    const inG = (B) => !g || groupOfBatch(S, B) === g;
    const q = (statuses, stage) => { const bs = Object.values(S.batches).filter(B => statuses.includes(B.status) && inG(B)); return { batches: bs.length, ids: bs.map(B => B.id), chunks_queued: bs.reduce((n, B) => n + (B.stages[stage]?.chunks.filter(c => c.state === 'queued').length ?? 0), 0) }; };
    const running = [];
    for (const B of Object.values(S.batches)) if (!examJob(B) && inG(B)) for (const [stage, st] of Object.entries(B.stages)) for (const c of st.chunks) if (c.state === 'running')
        running.push({ batch: B.id, group: groupOfBatch(S, B), stage, chunk: c.n, worker: c.worker, trials: c.ids.length, started: c.started, minutes: Math.round((Date.now() - Date.parse(c.started)) / 60000) });
    const slim = (e) => { const { worse, screen_ids, regressions, ...rest } = e; if (Array.isArray(rest.diff)) rest.diff = rest.diff.map(d => `${d.knob} ${d.from} -> ${d.to}`).join('; '); if (Array.isArray(rest.results) && rest.results.length > 8) rest.results = `${rest.results.length} setups`; return rest; };
    const ev = (existsSync(EVENTS) ? readLines(EVENTS) : readLines(LEDGER)).filter(hideExam).filter(e => !g || e.group === g || e.group === undefined && e.event === 'groups').slice(g ? -20 : -10).map(slim);
    const opts = loadOptions();
    const pieces = opts.pieces.map(p => ({ piece: p.piece, by: p.by, options: p.options, status: L.pieces[p.piece]?.status ?? 'in the code', example: p.example || undefined }));
    for (const [id, p] of Object.entries(L.pieces)) if (!pieces.some(x => x.piece === id)) pieces.push({ piece: id, by: p.agent, options: p.options, status: p.status });
    const common = { rate_last_hour: S.rate_last_hour ?? null, loop_stopped: S.stopped ?? null, stop_file: existsSync(STOP_FILE), running, workers: loopWorkers().workers,
        recent_events: ev, events_source: existsSync(EVENTS) ? 'events.jsonl' : 'ledger.jsonl (no events.jsonl yet)', pieces, option_file_errors: opts.errors };
    const pending = slatesPending().map(f => ({ slate: f.replace(/\.json$/, ''), group: readJSON(path.join(SLATES, 'pending', f), {}).group ?? null })).filter(x => !g || x.group === g);
    if (!g) {
        if (!S.groups) { // a state from before the groups (the loop splits it when it next starts)
            const inc = S.incumbent, IB = S.batches[inc.id];
            return out({ groups: null, note: 'the loop has not split into groups yet', incumbent: { id: inc.id, since: inc.since, settings: inc.settings, full: IB?.full ?? null }, pending_slates: pending.length, ...common });
        }
        return out({ groups: groupNamesOf(S).map(x => groupSummary(S, x)), how_to_choose: 'to_gain = what the group\'s best loses per trial x its trials (north-star points); work on one group per slate: lab_status with group for its detail',
            pending_slates: pending, ...common });
    }
    const inc = incOf(S, g), IB = S.batches[inc.id], G = S.groups[g], ss = seedSets(S, g);
    out({ group: g, about: aboutOf(g), standing: groupSummary(S, g),
        incumbent: { id: inc.id, since: inc.since, was: inc.was ?? null, screen_batch: inc.screen_batch, medium_batch: incMedium(S, g), full_batch: inc.full_batch, settings: inc.settings, full: IB?.full ?? null, medium: IB?.medium ?? null, screen: IB?.screen ?? null },
        stages: { screen: `${(G.screen_ids ?? []).length} trials x 1 (${SCREEN_SEED_SET}): the group's hardest, spread over its enemy kinds${/\+floor/.test(G.screen_pick ?? '') ? ` (skipping trials the reference scores under ${(G.screen_pick.split('+floor')[1])})` : ''}`, medium: `${(G.medium_ids ?? []).length} trials x 1 (${S.medium_seed_set ?? MEDIUM_SEED_SET})`, full: `${ss.full_ids.length} trials x ${S.test ? 1 : SUITE.repeats} (${FULL_SEED_SET}, ${fullsOn()} only)` },
        filler_search: { sigma: G.opt?.sigma ?? null },
        queue: { screen: q(['screen-queued', 'screening'], 'screen'), medium: q(['medium-queued', 'medium-running'], 'medium'), full: q(['full-queued', 'full-running'], 'full'),
            waiting_for_medium: Object.values(S.batches).filter(B => B.status === 'waiting' && inG(B)).map(B => B.id), waiting_for_full: Object.values(S.batches).filter(B => B.status === 'waiting-full' && inG(B)).map(B => B.id),
            extras: Object.values(S.batches).filter(B => B.status === 'extra-running' && !examJob(B) && (B.xgroup === g || groupOfBatch(S, B) === g)).map(B => B.id) },
        pending_slates: pending, ...common });
};
/** One group in a few numbers: its best, its full-run score on the group's trials, what it loses, its queue, its last full. */
function groupSummary(S, g) {
    const inc = incOf(S, g), sc = fullScoreOf(S, inc.full_batch, g), n = groupIds(g).length;
    const mine = Object.values(S.batches).filter(B => B.group === g && !examJob(B));
    const cnt = (st) => mine.filter(B => st.includes(B.status)).length;
    const lastFull = mine.filter(B => B.full).sort((a, b) => Date.parse(b.full_done ?? b.created) - Date.parse(a.full_done ?? a.created))[0];
    const loss = sc.mean === null ? null : r4(1 - sc.mean);
    return { group: g, about: aboutOf(g), trials: n, best: inc.id, since: inc.since, best_full_score: sc.mean, best_full_weighted: sc.weighted, scored_trials: sc.trials,
        loss_per_trial: loss, to_gain: loss === null ? null : +(loss * n).toFixed(1),
        queue: { screens: cnt(['screen-queued', 'screening']), waiting_medium: cnt(['waiting']), mediums: cnt(['medium-queued', 'medium-running']), waiting_full: cnt(['waiting-full']), fulls: cnt(['full-queued', 'full-running']) },
        tested: mine.filter(B => B.screen).length, fulls_done: mine.filter(B => B.full).length,
        last_full: lastFull ? { batch: lastFull.id, mean_diff: lastFull.full.mean, ci95: lastFull.full.ci, weighted_diff: lastFull.full.wmean, n: lastFull.full.n, became_best: lastFull.status === 'incumbent' || lastFull.status === 'was-incumbent' } : null };
}

C.results = () => {
    const S = STATE(), a = need('batch');
    if ((!S.batches[a] && a !== REF) || examJob(S.batches[a])) fail(`no batch ${a} in the loop's state`);
    const vsArg = argv.vs && argv.vs !== true ? String(argv.vs) : null;
    if (vsArg && ((!S.batches[vsArg] && vsArg !== REF) || examJob(S.batches[vsArg]))) fail(`no batch ${vsArg} in the loop's state`);
    // (groups) a setup is judged on its own group's trials: the batch's group, or --group for one that has none (the reference, a batch from before the groups)
    const own = groupOfBatch(S, S.batches[a]), ga = groupArg();
    if (own && ga && own !== ga) fail(`${a} is a setup of ${own}: it is judged only on that group (leave group out, or give ${own})`);
    const g = own ?? ga ?? null;
    if (g) needGroup(S, g); else if (S.groups) fail(`${a} has no group: give group (one of ${groupNamesOf(S).join(', ')})`);
    if (vsArg && g && groupOfBatch(S, S.batches[vsArg]) && groupOfBatch(S, S.batches[vsArg]) !== g) fail(`${vsArg} is a setup of ${groupOfBatch(S, S.batches[vsArg])}, not ${g}: compare setups of the same group`);
    const by = argv.by && argv.by !== true ? String(argv.by) : null;
    if (by && !(by in GROUP)) fail(`--by: one of ${Object.keys(GROUP).join(', ')}`);
    const only = argv.stage && argv.stage !== true ? String(argv.stage) : null;
    if (only && !STAGES.includes(only)) fail(`--stage: one of ${STAGES.join(', ')}`);
    const seeds = seedSets(S, g), stages = {}, inc = incOf(S, g);
    for (const stage of only ? [only] : STAGES) {
        const vs = vsArg ?? (stage === 'full' ? inc.full_batch : stage === 'medium' ? incMedium(S, g) : inc.screen_batch);
        if (vs === a) continue;
        const pairs = pairedTrials(S, a, vs, seeds[stage]); const ids = [...pairs.keys()];
        if (!ids.length) {
            const per = (b) => { const c = {}; for (const l of linesOf(S, b)) if (seeds[stage].has(l.seed)) c[workerOf(l)] = (c[workerOf(l)] ?? 0) + 1; return c; };
            const wa = per(a), wb = per(vs);
            if (Object.keys(wa).length) stages[stage] = { vs, n: 0, note: 'no machine-matched fights: the two ran on different workers (an extra of the other on these workers is needed)', fights_by_worker: { [a]: wa, [vs]: wb } };
            continue;
        }
        const r = { vs, ...summarize(pairs, ids),
            worst: ids.map(id => ({ trial_id: id, score: r4(pairs.get(id).a), vs_score: r4(pairs.get(id).b), diff: r4(pairs.get(id).a - pairs.get(id).b) })).sort((x, y) => x.diff - y.diff).slice(0, 10) };
        if (by) {
            const gr = new Map(); for (const id of ids) { const k = id.split('|')[GROUP[by]]; gr.set(k, [...(gr.get(k) ?? []), id]); }
            r.groups = Object.fromEntries([...gr].sort().map(([k, v]) => [k, summarize(pairs, v)]));
        }
        stages[stage] = r;
    }
    const B = S.batches[a];
    out({ batch: a, group: g, diff: B?.diff_text ?? null, status: B?.status ?? null, by, stage: only, rule: `machine-matched: a fight pairs only with the other batch's same trial_id + seed + repeat on the same worker; lines include extras${B?.reuse ? ` and the fights of ${B.reuse.join(', ')} (the same settings)` : ''}; per trial mean over its matched fights; only ${g ?? 'the'} group's trials`,
        stages, note: Object.keys(stages).length ? undefined : 'no machine-matched fights in common' });
};

C.options = () => {
    const S = STATE(), opts = loadOptions(), g = groupArg();
    if (g) needGroup(S, g);
    const list = optionList().map(o => {
        const t = triedOf(S, o, g);
        const by = g || !S.groups ? undefined : Object.fromEntries(groupNamesOf(S).map(x => [x, realBatches(S, x).filter(B => movedIn(B, o)).length]));
        return { path: o.key, type: o.type, ...(o.enum ? { enum: o.enum } : {}), ...(o.min !== undefined ? { min: o.min, max: o.max } : {}),
            default: o.default, description: o.description, origin: o.origin, new: triedOf(S, o).batches === 0, tried: t, ...(by ? { batches_by_group: by } : {}) };
    });
    out({ group: g, options: list, count: list.length, option_file_errors: opts.errors, note: g ? `tried: in ${g} only` : 'tried: over every group (lab_options with group for one)' });
};

C.history = () => {
    const S = STATE(), n = Number(argv.last ?? 30), g = groupArg();
    if (g) needGroup(S, g);
    const row = (B) => ({ id: B.id, group: B.group ?? null, created: B.created, how: howOf(B), why: B.why ?? null, slate: B.slate ?? null, parent: B.parent, diff: B.diff_text || null, status: B.status,
        screen: B.screen ? { weighted_diff: B.screen.wmean, mean_diff: B.screen.mean, ci95: B.screen.ci, n: B.screen.n, score: B.screen.cand, vs_score: B.screen.inc, vs: B.screen.vs } : null,
        medium: B.medium ? { weighted_diff: B.medium.wmean, mean_diff: B.medium.mean, ci95: B.medium.ci, n: B.medium.n, score: B.medium.cand, vs_score: B.medium.inc, vs: B.medium.vs, pass: B.medium.pass } : null,
        full: B.full ? { mean_diff: B.full.mean, ci95: B.full.ci, weighted_diff: B.full.wmean, n: B.full.n, vs: B.full.vs } : null, ...(B.reuse ? { reuses: B.reuse } : {}) });
    const all = Object.values(S.batches).filter(B => !examJob(B)).sort((x, y) => Date.parse(x.created) - Date.parse(y.created));
    if (g) return out({ group: g, batches: all.filter(B => groupOfBatch(S, B) === g).slice(-n).map(row) });
    if (!S.groups) return out({ batches: all.slice(-n).map(row) });
    const brief = (B) => ({ id: B.id, how: howOf(B), status: B.status, diff: B.diff_text || null, screen_weighted_diff: B.screen?.wmean ?? null, medium_weighted_diff: B.medium?.wmean ?? null, full_mean_diff: B.full?.mean ?? null, full_ci95: B.full?.ci ?? null });
    out({ note: 'the last 5 setups of each group; lab_history with group for one group\'s full history', groups: Object.fromEntries(groupNamesOf(S).map(x => {
        const mine = all.filter(B => B.group === x);
        return [x, { setups: mine.length, screened: mine.filter(B => B.screen).length, fulls: mine.filter(B => B.full).length, last: mine.slice(-5).map(brief) }];
    })), before_groups: all.filter(B => !groupOfBatch(S, B) && !B.extra_of).length });
};

C['start-test'] = () => {
    const S = STATE(), L = LAB(), src = need('slate');
    let doc; try { doc = JSON.parse(src === '-' ? readFileSync(0, 'utf8') : readFileSync(src, 'utf8')); } catch (e) { fail(`slate: ${e.message}`); }
    // (groups) a slate is for one group: its setups start from that group's best and are judged on its trials only
    if (doc.group && groupArg() && doc.group !== groupArg()) fail(`group: the slate says ${doc.group}, --group ${groupArg()}`);
    const g = doc.group ?? groupArg();
    if (!g) fail(`group is required: a slate is for one group (${groupNamesOf(S).join(', ') || groupNames().join(', ')})`);
    needGroup(S, g);
    const inc = incOf(S, g), ofG = (B) => B && B.group === g;
    const problems = [], setups = [];
    const opts = new Map(optionList().map(o => [o.key, o]));
    const norm = (s) => JSON.stringify(withOptionDefaults(s));
    // (2026-12-28) a setup cancelled before its screen gave a result was never tested: it does not count (its fights, if any, are reused)
    const untested = (B) => B.status === 'cancelled' && !B.screen;
    const tested = new Map(Object.values(S.batches).filter(B => B.settings && !B.extra_of && !B.exam_of && !B.rebaseline_of && B.group === g && !untested(B)).map(B => [norm(B.settings), B.id]));
    tested.set(norm(inc.settings), inc.id);
    const list = doc.setups ?? [];
    if (!Array.isArray(list)) fail('setups must be a list');
    if (list.length > 25) problems.push(`${list.length} setups: at most 25 in a slate (the first 25 checked)`);
    const seen = new Set();
    list.slice(0, 25).forEach((x, i) => {
        const at = `setups[${i}]`, errs = [];
        if (!x || typeof x.changes !== 'object' || Array.isArray(x.changes) || !Object.keys(x.changes ?? {}).length) { problems.push(`${at}: changes: an object of option path -> value`); return; }
        if (typeof x.why !== 'string' || !x.why.trim()) errs.push(`${at}: why (one line) is required`);
        const base = x.base ?? 'incumbent';
        const baseSettings = base === 'incumbent' || base === inc.id ? inc.settings : ofG(S.batches[base]) ? S.batches[base].settings : null;
        if (!baseSettings) errs.push(`${at}: base ${base}: not the incumbent or a setup of ${g}`);
        for (const [p, v] of Object.entries(x.changes)) {
            const o = opts.get(p);
            if (!o) { errs.push(`${at}: ${p}: no such option`); continue; }
            if (o.enum ? !o.enum.includes(v) : o.type === 'boolean' ? typeof v !== 'boolean' : (typeof v !== 'number' || (o.type === 'integer' && !Number.isInteger(v)) || v < o.min || v > o.max))
                errs.push(`${at}: ${p} = ${JSON.stringify(v)}: must be ${o.enum ? `one of ${o.enum.join(', ')}` : o.type === 'boolean' ? 'true or false' : `${o.type === 'integer' ? 'an integer' : 'a number'} in ${o.min}..${o.max}`}`);
        }
        let settings = null;
        if (!errs.length) {
            settings = JSON.parse(JSON.stringify(baseSettings));
            for (const [p, v] of Object.entries(x.changes)) setp(settings, p, v);
            for (const e of validateBatch({ batch: 'slate-check', settings })) errs.push(`${at}: ${e.replace(/^batch\./, '')}`);
            if (norm(settings) === norm(baseSettings)) errs.push(`${at}: changes nothing against its base ${base}`);
            else if (tested.has(norm(settings)) && x.retest !== true) errs.push(`${at}: these settings were already tested in ${g} as ${tested.get(norm(settings))} (set "retest": true to test them again)`);
            else if (seen.has(norm(settings))) errs.push(`${at}: the same settings as an earlier setup of this slate`);
        }
        if (errs.length) { problems.push(...errs); return; }
        seen.add(norm(settings));
        setups.push({ changes: x.changes, base, base_batch: base === 'incumbent' ? inc.id : base, why: x.why.trim(), settings, ...(x.retest === true ? { retest: true } : {}) });
    });
    const fulls = [], cancel = [], mediums = [];
    for (const b of doc.mediums ?? []) { // a screened setup to the medium stage (~300 trials x 1, any worker)
        const B = S.batches[b];
        if (!B || B.extra_of || !ofG(B)) problems.push(`mediums: ${b}: no such setup in ${g}`);
        else if (!screenDone(B)) problems.push(`mediums: ${b}: its screen is not done (${B.status})`);
        else if (B.medium || ['medium-queued', 'medium-running'].includes(B.status)) problems.push(`mediums: ${b}: already has a medium (${B.status})`);
        else if (B.full || !['waiting', 'rejected', 'cancelled'].includes(B.status)) problems.push(`mediums: ${b}: past the medium stage (${B.status})`);
        else if ((doc.fulls ?? []).includes(b)) problems.push(`mediums: ${b}: also in fulls (a full skips the medium)`);
        else mediums.push(b);
    }
    for (const b of doc.fulls ?? []) {
        const B = S.batches[b];
        if (!B || B.extra_of || !ofG(B)) problems.push(`fulls: ${b}: no such setup in ${g}`);
        else if (!screenDone(B)) problems.push(`fulls: ${b}: its screen is not done (${B.status})`);
        else if (B.full || ['full-queued', 'full-running', 'incumbent', 'not-better', 'was-incumbent'].includes(B.status)) problems.push(`fulls: ${b}: already has a full run (${B.status})`);
        else fulls.push(b);
    }
    for (const b of doc.cancel ?? []) {
        const B = S.batches[b];
        if (!B || !ofG(B)) problems.push(`cancel: ${b}: no such setup in ${g}`);
        else if (!['screen-queued', 'screening', 'waiting', 'medium-queued', 'medium-running', 'waiting-full', 'full-queued', 'full-running'].includes(B.status)) problems.push(`cancel: ${b}: not queued, waiting, in a medium or in a full run (${B.status})`);
        else cancel.push(b);
    }
    // (2026-12-26) retest_best: true re-runs the group's best's full (all its trials x 3, on the fulls worker, ahead of every other
    // full); when it is done its fights are the best's full that every later full is judged against (fulls of the group
    // finishing meanwhile wait for it). For a best whose full is old (an older harness / arena) or "reference".
    // (2026-12-28) retest_best may name stages: true = ["full"] (as before); "screen" / "medium" / "full" or a list of them.
    // "screen" / "medium" re-run the best's quick baselines on the current code (loop.js retest_baseline): a new batch with
    // the best's settings becomes at once the group's screen and / or medium baseline; the loop fights it on every worker
    // (as extras, first) and the group's screens / mediums wait for those fights and are judged against them. For a best
    // whose screen / medium fights are older than a harness or arena fix (e.g. the reference's, 2026-12-23/24).
    let retestBest = false, retestBase = [];
    if (doc.retest_best !== undefined && doc.retest_best !== false) {
        const STAGES = ['screen', 'medium', 'full'];
        const want = doc.retest_best === true ? ['full'] : typeof doc.retest_best === 'string' ? [doc.retest_best] : Array.isArray(doc.retest_best) ? doc.retest_best : null;
        const pendDocs = existsSync(path.join(SLATES, 'pending')) ? readdirSync(path.join(SLATES, 'pending')).filter(f => f.endsWith('.json')).map(f => [f, readJSON(path.join(SLATES, 'pending', f), {})]).filter(([, d]) => d.group === g) : [];
        if (!want || !want.length || want.some(x => !STAGES.includes(x))) problems.push('retest_best: true (the full), or one or a list of "screen", "medium", "full"');
        else {
            if (want.includes('full')) {
                const open = Object.values(S.batches).find(B => B.retest_best && B.group === g && ['full-queued', 'full-running'].includes(B.status));
                const pend = pendDocs.find(([, d]) => d.retest_best)?.[0];
                if (pend) problems.push(`retest_best: the pending ${pend.replace(/\.json$/, '')} already re-runs ${inc.id}'s full`);
                else if (open) problems.push(`retest_best: ${open.id} already re-runs ${open.retest_best}'s full`);
                else retestBest = true;
            }
            const quick = [...new Set(want.filter(x => x !== 'full'))];
            if (quick.length && !(S.features ?? []).includes('retest-baseline')) problems.push(`retest_best: ${quick.join(' / ')}: the running loop does not know this yet (it needs a restart on a commit with retest_baseline, 2026-12-28); nothing queued for ${quick.join(' / ')}`);
            else for (const st of quick) {
                const pend = pendDocs.find(([, d]) => (d.retest_baseline ?? []).includes(st))?.[0];
                const curB = S.batches[st === 'medium' ? incMedium(S, g) : inc.screen_batch];
                const running = curB?.rebaseline_of && (curB.extras ?? []).some(x => S.batches[x]?.xstage === st && S.batches[x]?.status === 'extra-running');
                if (st === 'medium' && !(S.groups?.[g]?.medium_ids ?? []).length) problems.push('retest_best: medium: the group has no medium list');
                else if (pend) problems.push(`retest_best: ${st}: the pending ${pend.replace(/\.json$/, '')} already re-runs ${inc.id}'s ${st} baseline`);
                else if (running) problems.push(`retest_best: ${st}: ${curB.id} is re-running ${inc.id}'s ${st} baseline now`);
                else retestBase.push(st);
            }
        }
    }
    if (!setups.length && !mediums.length && !fulls.length && !cancel.length && !retestBest && !retestBase.length) return out({ slate: null, group: g, accepted: 0, problems: problems.length ? problems : ['nothing to queue'] });
    mkdirSync(path.join(SLATES, 'pending'), { recursive: true });
    const used = [...['pending', 'accepted', 'done', 'rejected', ''].flatMap(d => existsSync(path.join(SLATES, d)) ? readdirSync(path.join(SLATES, d)) : []), ...Object.keys(S.slates ?? {}).map(k => `${k}.json`)]
        .map(n => Number((/^slate-(\d+)\.json$/.exec(n) ?? [])[1] ?? 0));
    const num = updateLab((L2) => { const n = Math.max(L2.slates.next ?? 1, ...used.map(x => x + 1)); L2.slates.next = n + 1; return n; });
    const id = `slate-${String(num).padStart(4, '0')}`;
    writeAtomic(path.join(SLATES, 'pending', `${id}.json`), JSON.stringify({ slate: id, group: g, created: now(), by: 'tester', note: doc.note ?? '', setups, mediums, fulls, cancel, ...(retestBest ? { retest_best: true } : {}), ...(retestBase.length ? { retest_baseline: retestBase } : {}), ...(retestBest || retestBase.length ? { retest_best_why: String(doc.retest_best_why ?? doc.note ?? '').trim() } : {}), problems }, null, 1) + '\n');
    out({ slate: id, group: g, accepted: setups.length, mediums, fulls, cancel, ...(retestBest ? { retest_best: `${inc.id}'s full (now ${inc.full_batch}) is re-run first; its new fights become the best's full` } : {}),
        ...(retestBase.length ? { retest_baseline: `${inc.id}'s ${retestBase.join(' + ')} baseline (now ${retestBase.map(st => st === 'medium' ? incMedium(S, g) : inc.screen_batch).join(' / ')}) is fought again on every worker; the group's ${retestBase.join(' / ')} tests wait for it and are judged against it` } : {}), problems });
};

// ---------------- worktrees: smoke, submit, merge ----------------
const gitIn = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).trim();
const gitTry = (dir, ...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }); return { ok: r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() }; };
function worktree() {
    const wt = path.resolve(need('worktree'));
    if (!existsSync(path.join(wt, '.git'))) fail(`${wt}: not a git checkout`);
    const dirty = gitIn(wt, 'status', '--porcelain', '--untracked-files=all', '--', 'src', 'tests/arena/options', 'tests/arena/*.js', 'tests/arena/*.json');
    return { wt, commit: gitIn(wt, 'rev-parse', 'HEAD'), branch: gitTry(wt, 'rev-parse', '--abbrev-ref', 'HEAD').out, dirty: dirty ? dirty.split('\n') : [] };
}
/** Imports the worktree's own suite.js in a child node (its option files, its schema). */
function wtSuite(wt, js) {
    const r = spawnSync(NODE, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(path.join(wt, 'tests/arena/suite.js'))}); ${js}`], { cwd: wt, encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) fail(`worktree suite.js: ${(r.stderr || '').trim().split('\n').slice(-3).join(' ')}`);
    return JSON.parse(r.stdout);
}
const box = () => { const b = smokeBox(); if (b.error) fail(b.error); return b; };
function rsh(cmd, { timeout = 120000, input, ok = false } = {}) {
    const b = box(), full = `${b.exports} ${cmd}`;
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', b.ssh, full], { encoding: 'utf8', timeout, input, maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 && !ok) throw new LabError(`${b.name}: ${cmd.slice(0, 80)}: ${(r.stderr || '').trim().slice(-400) || r.error || `exit ${r.status}`}`);
    return (r.stdout || '').trim();
}
/** The options a worktree adds against origin/combat-climb (the merge base): [{path, schema, default, origin}] */
function newOptionsOf(wt, base) {
    const files = gitIn(wt, 'diff', '--name-status', base, 'HEAD', '--', 'tests/arena/options').split('\n').filter(Boolean).map(l => l.split('\t'));
    const added = files.filter(f => f[0] === 'A').map(f => path.basename(f[1], '.json'));
    const all = wtSuite(wt, 'console.log(JSON.stringify(m.loadOptions()))');
    return { files, added, all, mine: all.options.filter(o => added.includes(o.origin)) };
}
const onValue = (o) => o.schema.type === 'boolean' ? true : o.schema.enum ? (o.path.endsWith('.version') ? o.schema.enum.at(-1) : o.schema.enum.find(x => x !== 'off')) : o.default;
function mergeBase(wt) {
    if (argv.base && argv.base !== true) { const r = gitTry(wt, 'rev-parse', String(argv.base)); if (!r.ok) fail(`--base ${argv.base}: unknown`); return r.out; } // (tests) checks against another base
    gitTry(wt, 'fetch', '-q', 'origin', BASE_BRANCH);
    const r = gitTry(wt, 'merge-base', 'HEAD', `origin/${BASE_BRANCH}`);
    if (!r.ok) fail(`${wt}: no merge base with origin/${BASE_BRANCH}`);
    return r.out;
}

C.smoke = async () => {
    const { wt, commit, dirty } = worktree();
    if (dirty.length) fail(`commit first: the smoke tests a commit (uncommitted: ${dirty.slice(0, 5).join(', ')})`);
    const S = STATE(), L = LAB();
    const base = mergeBase(wt);
    let settings, how;
    if (argv.settings && argv.settings !== true) { const d = readJSON(String(argv.settings), null); if (!d) fail(`--settings ${argv.settings}: not JSON`); settings = d.settings ?? d; how = `--settings ${argv.settings}`; }
    else {
        settings = JSON.parse(JSON.stringify(incOf(S, groupArg() && S.groups ? (needGroup(S, groupArg()), groupArg()) : null)?.settings ?? S.incumbent?.settings ?? Object.values(S.groups ?? {})[0]?.incumbent.settings));
        const n = newOptionsOf(wt, base), on = [];
        for (const o of n.mine) if (o.default === false || o.default === 'off' || o.default === 'v1') { setp(settings, o.path, onValue(o)); on.push(`${o.path}=${JSON.stringify(onValue(o))}`); }
        const whose = groupArg() ? `${groupArg()}'s best` : 'the starting setup';
        how = on.length ? `${whose} with the worktree's new pieces on: ${on.join(', ')}` : `${whose} (no new piece in the worktree)`;
    }
    const id = `smoke-${commit.slice(0, 7)}-${Date.now().toString(36)}`;
    const doc = { batch: id, note: `lab smoke of ${commit.slice(0, 7)}: ${how}`, settings, _meta: { loop: 'lab-smoke', kind: 'test' } };
    const errs = wtSuite(wt, `console.log(JSON.stringify(m.validateBatch(${JSON.stringify(doc)})))`);
    if (errs.length) fail(`settings fail the worktree's validateBatch: ${errs.join('; ')}`);
    const n = Number(argv.fights ?? 10);
    let ids;
    if (argv.trials && argv.trials !== true) ids = String(argv.trials).split(',');
    else { const sl = (groupArg() && S.groups?.[groupArg()]?.screen_ids) || S.screen_ids || []; ids = [...new Set([...Array(Math.min(n, sl.length)).keys()].map(i => sl[Math.floor(i * sl.length / Math.min(n, sl.length))]))]; }
    const known = new Set(trials().map(t => t.trial_id)); const bad = ids.filter(x => !known.has(x)); if (bad.length) fail(`unknown trials: ${bad.join(', ')}`);
    const SMOKE = box(), arenas = Math.min(SMOKE.arenas, ids.length);
    // the separate checkout, set up once (README: Smoke tests)
    const ready = rsh(`cd ${SMOKE.dir} 2>/dev/null && [ -d node_modules ] && [ -f "$ARENA_HOME/server/server.jar" ] && echo ready || echo missing`);
    if (ready !== 'ready') fail(`~/${SMOKE.dir} is not set up on ${SMOKE.name} (checkout + node_modules + $ARENA_HOME/server)`);
    if (rsh(`[ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo busy || echo free`) === 'busy') fail(`a smoke or a replay is already running on ${SMOKE.name}`);
    execFileSync('git', ['push', '-q', '-f', `${SMOKE.ssh}:${SMOKE.dir}`, `${commit}:refs/heads/lab-smoke`], { cwd: wt, stdio: 'pipe' });
    rsh(`cd ${SMOKE.dir} && git checkout -q -- tests/arena/harness.lock 2>/dev/null; git checkout -q --detach ${commit} && git rev-parse HEAD`);
    rsh(`cat > ${SMOKE.dir}/tests/arena/batches/${id}.json`, { input: JSON.stringify(doc, null, 1) });
    const rel = `tests/arena/results/${id}`;
    const bulk = `${SMOKE.node} "$PWD/tests/arena/bulk.js" --batch ${id} --stage screen --only ${ids.map(x => `'${x}'`).join(',')} --workers ${arenas} --first-slot ${SMOKE.slots[0]} --time-scale ${SMOKE.time_scale} --seed-set ${SCREEN_SEED_SET} --plan-size ${ids.length} --kind test`;
    const t0 = Date.now();
    let timedOut = false, startErr = null;
    try {
        rsh(`cd ${SMOKE.dir} && mkdir -p ${rel} && (tests/arena/server.sh status | grep -q '^running' || tests/arena/server.sh start >> ${rel}/smoke.log 2>&1) && ` +
            `(nohup ${bulk} >> ${rel}/smoke.log 2>&1 & echo $! > "$ARENA_HOME/loop-bulk.pid") && sleep 2 && echo started`, { timeout: 240000 });
        while (true) {
            await new Promise(r => setTimeout(r, 15000));
            const alive = rsh(`[ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo yes || echo no`, { ok: true, timeout: 30000 });
            if (alive === 'no') break;
            if (Date.now() - t0 > SMOKE_WAIT_MIN * 60000) { timedOut = true; break; }
        }
    } catch (e) { startErr = e.message; }
    const get = (cmd) => { try { return rsh(cmd, { ok: true, timeout: 120000 }); } catch { return ''; } };
    const lines = get(`cat ${SMOKE.dir}/${rel}/trials.jsonl 2>/dev/null`).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const bulkLog = get(`cat ${SMOKE.dir}/${rel}/smoke.log 2>/dev/null | tail -200`);
    const agentErr = get(`cd ${SMOKE.dir}/${rel} && grep -hE "Uncaught|Unhandled|TypeError|ReferenceError|SyntaxError|\\(lab\\) piece |\\(lab\\) [a-z0-9-]+\\.install:" runners/w*/agent.log 2>/dev/null | sort | uniq -c | sort -rn | head -20`);
    const runnerErr = get(`cd ${SMOKE.dir}/${rel} && grep -hE "did not join|Error:" runners/w*/runner.log 2>/dev/null | sort | uniq -c | sort -rn | head -20`);
    const pieceLog = get(`cd ${SMOKE.dir}/${rel} && grep -h "(lab) " runners/w*/agent.log 2>/dev/null | sort | uniq -c | head -10`);
    get(`cd ${SMOKE.dir} && tests/arena/worker-clean.sh`); // this checkout's arenas and its server only
    const left = get(`pgrep -f "${SMOKE.dir}/tests/arena/(bulk|run).js" | wc -l | tr -d ' '`);
    const restarts = (bulkLog.match(/runner \d+ exited/g) ?? []).length;
    const crashLines = agentErr.split('\n').filter(l => /Uncaught|Unhandled|\(lab\) piece/.test(l));
    const agentLeft = lines.filter(l => l.outcome === 'agent_left').length;
    const res = {
        ok: false, commit, batch: id, settings_how: how, planned: ids.length, fights: lines.length,
        crashes: agentLeft + crashLines.reduce((n, l) => n + Number(l.trim().split(' ')[0] || 1), 0),
        runner_errors: restarts + (runnerErr ? runnerErr.split('\n').filter(Boolean).length : 0) + (startErr ? 1 : 0) + (timedOut ? 1 : 0),
        golem_hits: lines.filter(l => l.golem_hits > 0).length, companion_hits: lines.filter(l => l.red_hits_on_companion > 0).length,
        invalid: lines.filter(l => l.outcome === 'invalid').length, minutes: +((Date.now() - t0) / 60000).toFixed(1), timed_out: timedOut, start_error: startErr,
        per_fight: lines.map(l => ({ trial_id: l.trial_id, outcome: l.outcome, score: r4(trialScore(l, NS)), kills: `${l.kills}/${l.mobs}`, health_left: l.health_left, duration: l.duration, golem_hits: l.golem_hits, red_hits_on_companion: l.red_hits_on_companion, slot: l.slot })),
        piece_log: pieceLog ? pieceLog.split('\n') : [], agent_errors: agentErr ? agentErr.split('\n') : [], runner_log_errors: runnerErr ? runnerErr.split('\n') : [],
        leftover_processes: Number(left) || 0, bulk_log_tail: bulkLog.split('\n').slice(-6),
    };
    res.ok = !startErr && !timedOut && res.fights >= ids.length && res.crashes === 0 && res.runner_errors === 0 && res.golem_hits === 0 && res.companion_hits === 0;
    const pid = gitTry(wt, 'diff', base, 'HEAD').out ? spawnSync('git', ['patch-id', '--stable'], { input: gitIn(wt, 'diff', base, 'HEAD'), encoding: 'utf8' }).stdout.split(' ')[0] : null;
    updateLab((L2) => { L2.smokes[commit] = { commit, ok: res.ok, at: now(), batch: id, fights: res.fights, patch_id: pid, worktree: wt }; });
    out(res);
};

// what each agent may touch in existing files: pure additions at these registration points (a Tactician), or a version
// switch (a Designer: removed lines only where an added line in the same hunk calls pick(...))
const REGISTRATION_POINTS = ['src/agent/fight/pieces/index.js', 'src/agent/combat.js', 'src/agent/reflexes.js', 'src/agent/modes.js', 'src/agent/library/skills.js', 'src/agent/fight/tactics.js', 'src/agent/fight/reflexes.js', 'src/agent/fight/targeting.js'];
function checks(wt, agent, commit) {
    const problems = [], notes = [];
    const base = mergeBase(wt);
    const files = gitIn(wt, 'diff', '--name-status', '-M', base, 'HEAD').split('\n').filter(Boolean).map(l => { const p = l.split('\t'); return { status: p[0][0], file: p.at(-1), from: p.length > 2 ? p[1] : undefined }; });
    if (!files.length) problems.push('no changes against origin/combat-climb');
    // 1. locked files and harness.lock untouched
    const locked = new Set([...LOCKED.map(f => `tests/arena/${f}`), 'tests/arena/harness.lock']);
    for (const f of files) if (locked.has(f.file) || (f.from && locked.has(f.from))) problems.push(`${f.file}: a locked file (suite.js LOCKED / harness.lock) changed`);
    // 2. option files: the new ones valid, none changed or removed
    const n = newOptionsOf(wt, base);
    for (const e of n.all.errors) problems.push(`option file: ${e}`);
    for (const [st, f] of n.files) if (st !== 'A') problems.push(`${f}: an existing option file ${st === 'D' ? 'deleted' : 'changed'}`);
    if (n.added.length !== 1) problems.push(`one piece per submission: ${n.added.length} new option files (${n.added.join(', ') || 'none'})`);
    const piece = n.added[0] ?? null;
    const P = n.all.pieces.find(p => p.piece === piece);
    if (piece && P && P.by !== agent) problems.push(`options/${piece}.json: by "${P.by}", submitted by ${agent}`);
    if (piece && P?.example) notes.push(`options/${piece}.json: "example": true (allOptions() leaves it out of the loop's knobs)`);
    const mine = n.mine;
    for (const o of mine) if (!(o.default === false || o.default === 'off' || o.default === 'v1' || (o.schema.type === 'integer' || o.schema.type === 'number'))) problems.push(`${o.path}: default ${JSON.stringify(o.default)} is not off / v1`);
    if (piece && !mine.some(o => o.schema.type === 'boolean' || o.schema.enum)) problems.push(`${piece}: no switch (a boolean or an enum) that turns it on`);
    if (agent === 'designer' && piece && !mine.some(o => o.path.endsWith('.version'))) problems.push(`${piece}: a Designer's piece is a <tactic>.version option (v2, ...)`);
    if (agent === 'tactician' && mine.some(o => o.path.endsWith('.version'))) problems.push(`${piece}: versions are the Designer's; a Tactician adds new switches`);
    if (piece && !existsSync(path.join(wt, 'src/agent/fight/pieces', piece, 'index.js'))) problems.push(`src/agent/fight/pieces/${piece}/index.js is missing (the piece's code; see pieces/index.js for its hooks)`);
    // 3. existing files: only additions at registration points (tactician) or a version switch (designer)
    const registration = [];
    for (const f of files) {
        if (f.file.startsWith('tests/arena/options/') || locked.has(f.file)) continue; // (reported above)
        const inPiece = piece && f.file.startsWith(`src/agent/fight/pieces/${piece}/`);
        if (f.status === 'A' && inPiece) continue;
        if (f.status === 'A') { problems.push(`${f.file}: a new file outside src/agent/fight/pieces/${piece ?? '<piece>'}/`); continue; }
        if (f.status === 'D') { problems.push(`${f.file}: deleted`); continue; }
        if (f.status === 'R') { problems.push(`${f.file}: renamed from ${f.from}`); continue; }
        if (!REGISTRATION_POINTS.includes(f.file)) { problems.push(`${f.file}: an existing file changed (only additions at: ${REGISTRATION_POINTS.join(', ')})`); continue; }
        const d = gitIn(wt, 'diff', '-U0', base, 'HEAD', '--', f.file);
        const hunks = d.split(/\n(?=@@)/).filter(h => h.startsWith('@@'));
        let added = 0, removed = 0, bad = 0;
        for (const h of hunks) {
            const ls = h.split('\n').slice(1), minus = ls.filter(l => l.startsWith('-')), plus = ls.filter(l => l.startsWith('+'));
            added += plus.length; removed += minus.length;
            if (minus.length && !(agent === 'designer' && plus.some(l => /\bpick\(/.test(l)))) bad++;
        }
        registration.push({ file: f.file, added, removed });
        if (bad) problems.push(`${f.file}: ${bad} hunk(s) change or remove existing lines (${agent === 'designer' ? 'only a version switch, pick(...), may replace a line' : 'only pure additions'})`);
    }
    // 4. a passing smoke on this exact commit (or, after a rebase, on the same patch)
    const L = LAB(), diff = gitIn(wt, 'diff', base, 'HEAD');
    const pid = diff ? spawnSync('git', ['patch-id', '--stable'], { input: diff, encoding: 'utf8' }).stdout.split(' ')[0] : null;
    const sm = L.smokes[commit] ?? Object.values(L.smokes).find(s => s.ok && pid && s.patch_id === pid);
    if (!sm) problems.push(`no smoke of ${commit.slice(0, 7)}: run lab.js smoke --worktree ${wt}`);
    else if (!sm.ok) problems.push(`the smoke of ${commit.slice(0, 7)} failed (${sm.batch})`);
    else if (sm.commit !== commit) notes.push(`smoke ${sm.batch} ran ${sm.commit.slice(0, 7)}, the same patch before the rebase`);
    return { problems, notes, piece, base, files, registration, options: mine.map(o => o.path), diff, diff_stat: gitIn(wt, 'diff', '--stat', base, 'HEAD') };
}

C.submit = () => {
    const { wt, commit, branch, dirty } = worktree(), agent = need('agent'), summary = need('summary');
    if (!IDEAS.includes(agent)) fail('--agent: tactician or designer');
    const c = checks(wt, agent, commit);
    if (dirty.length) c.problems.push(`uncommitted changes: ${dirty.slice(0, 5).join(', ')}`);
    const L = LAB();
    if (c.piece && L.pieces[c.piece] && ['merged'].includes(L.pieces[c.piece].status)) c.problems.push(`${c.piece}: already merged`);
    const ok = !c.problems.length;
    if (ok) updateLab((L2) => { L2.pieces[c.piece] = { piece: c.piece, agent, status: 'submitted', commit, branch, worktree: wt, summary, options: c.options, submitted: now() }; });
    out({ ok, problems: c.problems, notes: c.notes, piece: c.piece, agent, commit, base: c.base, files: c.files.map(f => `${f.status} ${f.file}`), registration_changes: c.registration,
        diff_stat: c.diff_stat, diff: c.diff.length > 60000 ? c.diff.slice(0, 60000) + '\n... (diff cut at 60000 characters)' : c.diff, options: c.options, recorded: ok ? 'submitted' : null });
};

C.merge = () => {
    const { wt, dirty } = worktree(), agent = need('agent'), dry = !!argv.dry;
    if (dirty.length) fail(`uncommitted changes in ${wt}`);
    const L = LAB();
    const p = Object.values(L.pieces).find(x => x.agent === agent && x.status === 'submitted');
    if (!p) fail(`${agent} has no submitted piece`);
    gitIn(wt, 'fetch', '-q', 'origin', BASE_BRANCH);
    const rb = gitTry(wt, 'rebase', '-q', `origin/${BASE_BRANCH}`);
    if (!rb.ok) { gitTry(wt, 'rebase', '--abort'); fail(`rebase onto origin/${BASE_BRANCH} failed: ${rb.err.slice(0, 300)}`); }
    const commit = gitIn(wt, 'rev-parse', 'HEAD');
    const c = checks(wt, agent, commit);
    if (c.piece !== p.piece) c.problems.push(`the worktree's piece is ${c.piece}, the submitted one ${p.piece}`);
    if (c.problems.length) return out({ ok: false, merged: false, problems: c.problems, commit });
    if (dry) return out({ ok: true, merged: false, dry: true, piece: p.piece, commit, would_push: `${commit.slice(0, 7)} -> origin ${BASE_BRANCH}`, notes: c.notes });
    const push = gitTry(wt, 'push', 'origin', `HEAD:refs/heads/${BASE_BRANCH}`);
    if (!push.ok) fail(`push to origin ${BASE_BRANCH} failed: ${push.err.slice(0, 300)}`);
    updateLab((L2) => { L2.pieces[p.piece] = { ...(L2.pieces[p.piece] ?? p), status: 'merged', merged: now(), commit }; });
    event({ event: 'piece-merged', piece: p.piece, agent, options: c.options, commit });
    out({ ok: true, merged: true, piece: p.piece, commit, options: c.options, notes: c.notes });
};

C.reject = () => {
    const agent = need('agent'), reason = need('reason'), L = LAB();
    const p = Object.values(L.pieces).find(x => x.agent === agent && x.status === 'submitted');
    if (!p) fail(`${agent} has no submitted piece`);
    updateLab((L2) => { L2.pieces[p.piece] = { ...(L2.pieces[p.piece] ?? p), status: 'rejected', rejected: now(), reason }; });
    event({ event: 'piece-rejected', piece: p.piece, agent, reason });
    out({ ok: true, piece: p.piece, status: 'rejected' });
};

C.decline = () => {
    const agent = need('agent'), reason = need('reason');
    if (!IDEAS.includes(agent)) fail('--agent: tactician or designer');
    updateLab((L) => { (L.declines ??= []).push({ agent, reason, at: now() }); });
    event({ event: 'piece-declined', agent, reason });
    out({ ok: true, agent, declined: reason });
};

C.health = () => {
    const S = STATE(), W = WORKERS(), problems = [], details = {};
    const gh = groupArg(); if (gh) needGroup(S, gh);
    // workers: reachable, the loop's own gate view
    const lw = loopWorkers();
    details.workers = W.workers.filter(w => !w.disabled).map(w => {
        const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', w.ssh, 'echo up'], { encoding: 'utf8', timeout: 20000 });
        const g = lw.workers.find(x => x.name === w.name);
        return { name: w.name, reachable: (r.stdout || '').trim() === 'up', loop_gate: g?.open ?? null, why: g?.why ?? null, window: w.window ?? null };
    });
    details.loop_view_at = lw.at;
    for (const w of details.workers) if (!w.reachable && w.loop_gate) problems.push(`${w.name}: unreachable but the loop counts it open`);
    const prim = W.workers.find(w => w.primary && !w.disabled)?.name;
    if (!prim) problems.push('no enabled primary worker in workers.json');
    else if (!details.workers.find(w => w.name === prim)?.reachable) problems.push(`${prim} (the primary) unreachable`);
    // rate
    details.rate_last_hour = S.rate_last_hour ?? null;
    if (!S.stopped && (S.rate_last_hour ?? 0) < 100) problems.push(`fight rate ${S.rate_last_hour}/h in the last hour`);
    // per worker: the last 500 lines of the newest batches
    const bs = Object.values(S.batches).sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
    const per = {}, names = W.workers.filter(w => !w.disabled).map(w => w.name);
    for (const B of bs.slice(0, 80)) { // newest batches first ("at" is the bots' scaled clock: order by batch, then line)
        const ls = readLines(trialsFile(B.id)).reverse();
        for (const l of ls) { const w = workerOf(l); (per[w] ??= []); if (per[w].length < 500) per[w].push(l); }
        if (names.every(n => (per[n]?.length ?? 0) >= 500)) break;
    }
    details.per_worker = {};
    for (const [w, ls] of Object.entries(per)) {
        const n = ls.length, c = (f) => ls.filter(f).length;
        const cfg = W.workers.find(x => x.name === w), want = cfg?.time_scale ?? W.time_scale;
        const scales = [...new Set(ls.slice(0, 100).map(l => l.time_scale))];
        const d = { lines: n, newest: ls[0]?.at, invalid: r4(c(l => l.outcome === 'invalid') / n), agent_left: r4(c(l => l.outcome === 'agent_left') / n), timeout: r4(c(l => l.outcome === 'timeout') / n),
            time_scale_seen: scales, time_scale_config: want };
        details.per_worker[w] = d;
        if (d.invalid > 0.05) problems.push(`${w}: ${(d.invalid * 100).toFixed(1)}% invalid fights (last ${n})`);
        if (d.agent_left > 0.02) problems.push(`${w}: ${(d.agent_left * 100).toFixed(1)}% agent_left (RED dropped out; last ${n})`);
        if (scales.some(s => s !== want)) problems.push(`${w}: time_scale ${scales.join('/')} in its newest fights, workers.json says ${want}`);
    }
    // machine offsets: the incumbent's screen + extras, per worker, on the trials every worker ran (a group's best with --group; else the first group's)
    const inc = incOf(S, gh ?? groupNamesOf(S)[0] ?? null).screen_batch, ls = linesOf(S, inc), byW = {};
    for (const l of ls) { const s = trialScore(l, NS); if (s === null) continue; ((byW[workerOf(l)] ??= {})[lineKey(l)] ??= []).push(s); }
    const ws = Object.keys(byW).filter(w => names.includes(w)); // (today's workers; a retired one's old fights stay out)
    const common = ws.length ? Object.keys(byW[ws[0]]).filter(k => ws.every(w => byW[w][k])) : [];
    const mean = (w) => common.length ? common.reduce((a, k) => a + byW[w][k].reduce((x, y) => x + y, 0) / byW[w][k].length, 0) / common.length : null;
    details.machine_offsets = { batch: inc, extras: S.batches[inc]?.extras ?? [], common_fights: common.length, mean: Object.fromEntries(ws.map(w => [w, r4(mean(w))])) };
    for (let i = 0; i < ws.length; i++) for (let j = i + 1; j < ws.length; j++) { const d = Math.abs(mean(ws[i]) - mean(ws[j])); if (common.length >= 10 && d > 0.05) problems.push(`machine offset: ${ws[i]} vs ${ws[j]} ${d.toFixed(3)} apart on ${common.length} shared fights of ${inc}`); }
    // stalled chunks
    details.stalled = [];
    for (const B of Object.values(S.batches)) for (const [stage, st] of Object.entries(B.stages)) for (const c of st.chunks)
        if (c.state === 'running' && Date.now() - Date.parse(c.started) > 90 * 60000) details.stalled.push({ batch: B.id, stage, chunk: c.n, worker: c.worker, minutes: Math.round((Date.now() - Date.parse(c.started)) / 60000) });
    for (const s of details.stalled) problems.push(`stalled: ${s.batch} ${s.stage} chunk ${s.chunk} on ${s.worker}, ${s.minutes} min`);
    // the loop process
    const lc = spawnSync('launchctl', ['list'], { encoding: 'utf8' }).stdout?.split('\n').find(l => /com\.red\.arena-loop$/.test(l)) ?? '';
    const pid = lc.split('\t')[0];
    details.loop = { launchd: lc || null, pid: pid && pid !== '-' ? Number(pid) : null, stop_file: existsSync(STOP_FILE), stopped: S.stopped ?? null, last_log: lw.at };
    if (!details.loop.pid && !existsSync(STOP_FILE)) problems.push('the loop is not running (and no stop file)');
    const lastAt = logTime(lw.at);
    if (details.loop.pid && lastAt && Date.now() - lastAt > 10 * 60000) problems.push(`the loop's log is quiet since ${lw.at}`);
    // loop.log errors
    const tail = tailFile(LOOP_LOG, 300000).split('\n');
    details.log_errors = tail.filter(l => /tick error|error:|start failed|not used|failed|stopping:/i.test(l)).slice(-10).map(l => l.slice(0, 300));
    const recentErr = details.log_errors.filter(l => { const t = logTime(l); return t && Date.now() - t < 3600000; });
    if (recentErr.length) problems.push(`${recentErr.length} error line(s) in the loop's log in the last hour`);
    // the held-out exam (here only: the Tester never sees it): each new best vs the best before it, on exam seeds
    const exam = (S.exam?.pairs ?? []).filter(p => p.done && p.result && (!gh || p.group === gh)).map(p => ({ group: p.group ?? null, batch: p.batch, vs: p.vs, mean: p.result.mean, ci: p.result.ci, wmean: p.result.wmean, n: p.result.n, ...(p.result.absolute ? { absolute: true } : {}), at: p.done }));
    const examPending = (S.exam?.pairs ?? []).filter(p => !p.done && (!gh || p.group === gh)).map(p => ({ group: p.group ?? null, batch: p.batch, vs: p.vs, queued: p.queued,
        jobs: Object.values(S.batches).filter(B => B.exam_of && [p.batch, p.vs].includes(B.exam_of)).map(B => ({ job: B.id, of: B.exam_of, status: B.status, chunks_done: B.stages.exam.chunks.filter(c => c.state === 'done').length, chunks: B.stages.exam.chunks.length })) }));
    for (const e of exam) if (e.vs && e.ci?.[1] < 0) problems.push(`exam${e.group ? ` (${e.group})` : ''}: the new best ${e.batch} scores below ${e.vs} on the held-out exam (mean ${e.mean}, CI [${e.ci.join(', ')}]): the new best looks overfit to the practice fights`);
    out({ ok: !problems.length, problems, exam, exam_pending: examPending, details });
};

C.pause = () => {
    const reason = need('reason');
    mkdirSync(LOOP, { recursive: true });
    writeFileSync(STOP_FILE, `${now()} lab pause: ${reason}\n`);
    event({ event: 'lab-paused', reason });
    out({ ok: true, paused: true, stop_file: STOP_FILE, note: 'the loop halts at its next poll (30 s) and cleans every worker' });
};
C.resume = () => {
    if (existsSync(STOP_FILE)) unlinkSync(STOP_FILE);
    event({ event: 'lab-resumed' });
    const r = spawnSync('launchctl', ['kickstart', `gui/${process.getuid()}/com.red.arena-loop`], { encoding: 'utf8' });
    out({ ok: r.status === 0, resumed: true, kickstart: (r.stderr || r.stdout || '').trim() || 'ok' });
};

// revert --group G --to <batch id|reference> --reason "..." [--by red|lab-manager]   (Red / the lab manager)
// the group's incumbent back to an earlier one (a batch that was its incumbent, or the reference): a request file the
// loop takes at its next poll (loop.js takeRequests; the outcome in results/loop/requests/done/<id>.json)
C.revert = () => {
    const S = STATE(), g = need('group'), to = need('to'), reason = need('reason'), by = argv.by && argv.by !== true ? String(argv.by) : 'red';
    if (!['red', 'lab-manager'].includes(by)) fail('--by red | lab-manager (only Red and the lab manager revert)');
    const inc = needGroup(S, g).incumbent, T = S.batches[to];
    if (to === inc.id) fail(`${to} is already the incumbent of ${g}`);
    if (to !== REF && !(T && T.group === g && T.status === 'was-incumbent')) fail(`${to}: not an earlier incumbent of ${g} (a batch of ${g} with status was-incumbent, or ${REF})`);
    const id = `revert-${g}-${now().replace(/[-:.]/g, '').slice(0, 15)}`;
    const doc = { kind: 'revert', request: id, group: g, to, reason, by, created: now(), from: inc.id };
    writeAtomic(path.join(LOOP, 'requests', 'pending', `${id}.json`), JSON.stringify(doc, null, 1) + '\n');
    out({ ok: true, request: id, group: g, from: inc.id, to, note: 'the loop takes it at its next poll (30 s): see status --group and results/loop/requests/done/' });
};

// (2026-12-30) a slate closed only by cancellations (no setup of it got a quick-test result) wakes no one: nothing was learned
const cancelledOnly = (e) => e.event === 'slate-done' && !!e.results?.length && e.results.every(r => r.status === 'cancelled' && !r.screen);

C['wake-plan'] = () => {
    const L = LAB(), ev = readLines(EVENTS).filter(e => !cancelledOnly(e)), t = (x) => x ? Date.parse(x) : 0;
    const S = existsSync(STATE_FILE) ? STATE() : null;
    const wk = (a) => t(L.wakes[a]?.at);
    const reasons = [];
    // ideas (Tactician + Designer, together)
    const ideasAt = Math.max(wk('tactician'), wk('designer'));
    const lastSlate = [...ev].reverse().find(e => e.event === 'slate-done');
    const slatesSince = ev.filter(e => e.event === 'slate-done' && t(e.at) > ideasAt).length;
    const theirs = Object.values(L.pieces).filter(p => IDEAS.includes(p.agent));
    const untried = S ? theirs.filter(p => p.status === 'merged' && !pieceTried(S, L, p.piece)).map(p => p.piece) : [];
    const waiting = theirs.filter(p => p.status === 'submitted').map(p => p.piece);
    const ideas = !!lastSlate && t(lastSlate.at) > ideasAt && slatesSince >= 10 && !untried.length && !waiting.length;
    reasons.push(`ideas: ${ideas ? 'wake' : 'no'} (${slatesSince} slate-done since their last wake, need 10${untried.length ? `; untried merged: ${untried.join(', ')}` : ''}${waiting.length ? `; awaiting review: ${waiting.join(', ')}` : ''})`);
    // tester
    const testerAt = wk('tester');
    const newer = ev.filter(e => ['slate-done', 'full-done'].includes(e.event) && t(e.at) > testerAt);
    let tester = false;
    if (newer.length && !ideas) {
        const ideasWokenSince = ideasAt > testerAt; // the ideas were woken for this round
        const answered = (a) => theirs.some(p => p.agent === a && t(p.submitted) > wk(a)) || theirs.some(p => p.agent === a && t(p.merged) > wk(a)) || (L.declines ?? []).some(d => d.agent === a && t(d.at) > wk(a));
        const both = IDEAS.every(answered), late = Date.now() - ideasAt > 90 * 60000;
        tester = !ideasWokenSince || both || late;
        reasons.push(`tester: ${tester ? 'wake' : 'no'} (${newer.length} slate/full-done since his last wake; ${!ideasWokenSince ? 'ideas not woken for it' : both ? 'both idea agents answered' : late ? '90 min since the ideas woke' : 'waiting for the idea agents (up to 90 min)'})`);
    } else reasons.push(`tester: no (${newer.length ? 'the idea agents wake first' : 'no slate-done / full-done since his last wake'})`);
    // lab manager
    const lmAt = wk('lab-manager');
    const fulls = ev.filter(e => e.event === 'full-done' && t(e.at) > lmAt).length;
    const exams = ev.filter(e => e.event === 'exam-done' && t(e.at) > lmAt).length;
    const lab_manager = fulls > 0 || exams > 0;
    reasons.push(`lab_manager: ${lab_manager ? 'wake' : 'no'} (${fulls} full-done, ${exams} exam-done since its last wake)`);
    out({ tester, ideas, lab_manager, reason: reasons.join('; '), last_wakes: Object.fromEntries(AGENTS.map(a => [a, L.wakes[a]?.at ?? null])), events: ev.length });
};

C['mark-woken'] = () => {
    const agent = need('agent');
    if (!AGENTS.includes(agent)) fail(`--agent: ${AGENTS.join(', ')}`);
    const ev = readLines(EVENTS).filter(e => !cancelledOnly(e));
    const want = agent === 'tester' ? ['slate-done', 'full-done'] : agent === 'lab-manager' ? ['full-done', 'exam-done'] : ['slate-done'];
    const e = [...ev].reverse().find(x => want.includes(x.event));
    const woken = { at: now(), event: e ? { event: e.event, at: e.at, slate: e.slate, batch: e.batch } : null };
    updateLab((L) => { L.wakes[agent] = woken; });
    out({ ok: true, agent, woken });
};

C.events = () => {
    const since = Number(argv.since ?? 0);
    if (!existsSync(EVENTS)) return out({ events: [], offset: 0 });
    const size = statSync(EVENTS).size, start = Math.min(since, size);
    const fd = openSync(EVENTS, 'r'), buf = Buffer.alloc(size - start); readSync(fd, buf, 0, buf.length, start); closeSync(fd);
    const end = buf.lastIndexOf(0x0a) + 1; // only whole lines
    const events = buf.subarray(0, end).toString('utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
        .filter(e => !argv['no-exam'] || hideExam(e)); // --no-exam: what any agent but the lab manager may be shown
    out({ events, offset: start + end });
};

// ---------------- (lab replay) a batch's fights, and replaying one (replay.js) ----------------
//   fights --batch B [--trial T] [--worst 20]    that batch's fights from trials.jsonl (+ its extras), the worst first
//   replay --batch B --trial T [--repeat r] [--seed S] [--vs B2] [--time-scale N]   one fight again on the primary, with a
//          timeline, a text summary, still frames and the video (results/replays/<id>/)
C.fights = () => {
    const b = need('batch'), S = readJSON(STATE_FILE, null);
    // (groups) one group's fights: the batch's own group (a setup's fights count only there), or --group for a batch
    // without one (the reference, a batch from before the groups); none at all: every fight, with a per-group summary
    const own = S ? groupOfBatch(S, S.batches?.[b]) : null, ga = groupArg();
    if (own && ga && own !== ga) fail(`${b} is a setup of ${own}: its fights are judged only there (leave group out, or give ${own})`);
    const g = own ?? ga ?? null;
    if (g && S?.groups) needGroup(S, g);
    const all = (S?.batches?.[b] ? linesOf(S, b) : readLines(trialsFile(b))).filter(l => argv.trial === undefined || argv.trial === true || l.trial_id === String(argv.trial));
    const ls = g ? all.filter(l => groupOf(l.trial_id) === g) : all;
    if (!ls.length) fail(`no fights for ${b}${g ? ` in ${g}` : ''}${argv.trial ? ` / ${argv.trial}` : ''} (results/${b}/trials.jsonl)`);
    let by_group;
    if (!g) { by_group = {}; for (const l of ls) { const x = groupOf(l.trial_id), s = trialScore(l, NS), a = by_group[x] ??= { fights: 0, sum: 0 }; a.fights++; a.sum += s ?? 0; } for (const a of Object.values(by_group)) { a.mean_score = r4(a.sum / a.fights); delete a.sum; } }
    const n = Number(argv.worst ?? 20);
    const fights = ls.map(l => ({ score: r4(trialScore(l, NS)), trial_id: l.trial_id, repeat: l.repeat, seed: l.seed, outcome: l.outcome, kills: `${l.kills}/${l.mobs}`,
        health_left: l.health_left, lowest_health: l.lowest_health, duration: l.duration, damage_taken: l.damage_taken, damage_blocked: l.damage_blocked, death_cause: l.death_cause,
        hits_taken_by: l.hits_taken_by, hits_landed: l.hits_landed, golem_hits: l.golem_hits, companion: l.companion, companion_survived: l.companion_survived,
        red_hits_on_companion: l.red_hits_on_companion, worker: workerOf(l), batch: l.batch, time_scale: l.time_scale }))
        .sort((x, y) => (x.score ?? -1) - (y.score ?? -1) || String(x.trial_id).localeCompare(String(y.trial_id)));
    const outcomes = {}; for (const f of fights) outcomes[f.outcome] = (outcomes[f.outcome] ?? 0) + 1;
    out({ batch: b, group: g, ...(by_group ? { by_group } : {}), fights_total: fights.length, outcomes, mean_score: r4(fights.reduce((a, f) => a + (f.score ?? 0), 0) / fights.length), shown: Math.min(n, fights.length),
        fights: fights.slice(0, n), replay_with: `lab.js replay --batch ${b} --trial '<trial_id>' --repeat <repeat>` });
};

C.replay = () => {
    const args = [path.join(here, 'replay.js'), '--trial', need('trial')];
    for (const k of ['batch', 'settings', 'repeat', 'seed', 'seed-set', 'vs', 'time-scale', 'commit']) if (argv[k] !== undefined && argv[k] !== true) args.push(`--${k}`, String(argv[k]));
    if (!argv.batch && !argv.settings) fail('--batch or --settings');
    // (groups) a trial of the batch's group (or of --group)
    const S = readJSON(STATE_FILE, null), trial = String(argv.trial), tg = groupOf(trial);
    const own = S && argv.batch && argv.batch !== true ? groupOfBatch(S, S.batches?.[String(argv.batch)]) : null, ga = groupArg();
    if (ga && !groupNames().includes(ga)) fail(`no group ${ga}`);
    if (ga && tg !== ga) fail(`${trial} is a trial of ${tg}, not ${ga}`);
    if (own && tg !== own) fail(`${argv.batch} is a setup of ${own}; ${trial} is a trial of ${tg}`);
    const r = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20 * 60000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LAB_RESULTS: RES } });
    let res; try { res = JSON.parse((r.stdout || '').trim().split('\n').at(-1)); } catch { fail(`replay.js: ${(r.stderr || r.stdout || '').trim().slice(-400) || `exit ${r.status}`}`); }
    if (res.error) fail(res.error);
    out(res);
};

// ---------------- (groups) each group's best setup: for Red, who combines them by hand (read-only) ----------------
//   bests [--group G]   per group: the best setup's id, since, its settings, what it changes from the reference, its
//                       full-run score on the group's trials (its own mean, and paired vs the reference) and the full run
//                       that made it the best
C.bests = () => {
    const S = STATE(), only = groupArg();
    if (only) needGroup(S, only);
    if (!S.groups) fail('the loop has no groups yet');
    const ref = readJSON(path.join(here, 'batches', 'reference.json'), {}).settings ?? {};
    const diffs = (a, b, at = []) => { const outd = []; for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) { const x = a?.[k], y = b?.[k]; if (x && typeof x === 'object' && !Array.isArray(x) && y && typeof y === 'object') outd.push(...diffs(x, y, [...at, k])); else if (JSON.stringify(x) !== JSON.stringify(y)) outd.push({ option: [...at, k].join('.'), reference: x ?? null, best: y ?? null }); } return outd; };
    const groups = (only ? [only] : groupNamesOf(S)).map(g => {
        const inc = incOf(S, g), B = S.batches[inc.id], ss = seedSets(S, g);
        const own = fullScoreOf(S, inc.full_batch, g);
        let vsRef = null;
        // machine for machine: the best's full that shares a machine with the reference's (the newest one that does; after the
        // fulls moved to fighen-vm, 2026-12-29, that is the one from mbp-boss)
        const vsFull = [inc.full_batch, ...(inc.full_was ?? []).slice().reverse()].map(b => [b, b === REF ? 0 : pairedTrials(S, b, REF, ss.full).size]).find(([, n]) => n >= groupIds(g).length * 0.8)?.[0] ?? inc.full_batch;
        if (vsFull !== REF) { const p = pairedTrials(S, vsFull, REF, ss.full); const s = summarize(p, [...p.keys()]); vsRef = { full: vsFull, n: s.n, mean_diff: s.mean_diff, ci95: s.ci95, weighted_diff: s.weighted_diff, score: s.score, reference_score: s.vs_score }; }
        return { group: g, about: aboutOf(g), trials: groupIds(g).length, best: inc.id, since: inc.since, was: inc.was ?? null,
            full_score: { mean: own.mean, weighted: own.weighted, trials: own.trials, fights: own.fights },
            vs_reference: vsRef ?? (inc.id === REF ? 'the reference itself' : null),
            promoted_by: B?.full ? { vs: B.full.vs, mean_diff: B.full.mean, ci95: B.full.ci, weighted_diff: B.full.wmean, n: B.full.n } : null,
            changes_from_reference: diffs(withOptionDefaults(ref), withOptionDefaults(inc.settings)), settings: inc.settings };
    });
    out({ note: 'each group\'s best setup, judged only on its own trials (full runs on the fulls worker, seed set reference; vs_reference on the machine both ran on); combining them into RED\'s fight code is done by hand', groups });
};

// ---------------- main ----------------
const cmd = argv._[0];
try {
    if (!C[cmd]) fail(`usage: lab.js ${Object.keys(C).join(' | ')} [--flags]`);
    await C[cmd]();
} catch (e) {
    process.stdout.write(JSON.stringify({ error: e instanceof LabError ? e.message : `${e.message}` }) + '\n');
    process.exit(1);
}
