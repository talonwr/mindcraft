#!/usr/bin/env node
// (climb loop) The overnight auto-research loop for RED's combat settings. Runs ON THE MINI (launchd
// com.red.arena-loop) and only coordinates over SSH, like coord.js; the Mini's own arenas (worker "mini") are a
// local worker in ~/red/arena-worker, only in its night window. No AI anywhere: candidates come from a
// coordinate / random-perturbation search over batch.schema.json's knobs around the current best.
//
//   node tests/arena/loop.js                      # run (resumes from results/loop/state.json)
//   node tests/arena/loop.js --status             # incumbent, candidates, queue
//   touch tests/arena/results/loop/stop           # halts it at the next poll; every worker's arenas cleaned
//   node tests/arena/loop.js --test --only-workers mini,mbp14 --ignore-window   # tiny screen + tiny full, kind test
//
// 1. Difficulty per trial = max(0.2, 1 - the reference batch's mean score) (score.js / north-star.json).
// 2. Screen = a group's 50 hardest trials by the reference, spread over its enemy kinds (suite.js spreadScreenTrials), on ONE fixed seed set
//    (SCREEN_SEED_SET) for every candidate and for the incumbent, so the comparison is paired seed for seed.
//    Medium (lab, 2026-12-22) = ~300 informative trials (reference mean 0.1..0.9, not in the screen, spread over the
//    scenarios: S.medium_ids, picked once) x 1 on its own seed set (MEDIUM_SEED_SET), on any worker, machine-matched
//    against the incumbent's medium like a screen. Order: screen pass -> 'waiting' -> medium -> 'waiting-full' -> full.
//    The exam seed set (suite.json exam) is run here only for the lab manager: each new incumbent and the one before it,
//    on the fulls worker, into results/<exam job>/exam.jsonl; it never feeds a keep / revert decision.
// 3. A candidate = the incumbent's settings with 1-3 knobs moved (or one coordinate step), valid against the
//    schema, written to batches/<id>.json with _meta {parent, ...}.
// 4. Screen (1 repeat): difficulty-weighted paired mean difference vs the incumbent's screen > --screen-margin ->
//    full stage (the whole suite x 3 on the reference's own seeds: seed set "reference", so every full pairs seed
//    for seed with the reference and with each other). A full whose paired difference vs the incumbent's full has
//    a 95% CI above 0 (score.js compare's t interval, here over the full-stage lines only) and a positive weighted
//    difference becomes the incumbent. Ledger: results/loop/ledger.jsonl (every event), state.json (everything).
// 5. Chunks of trial_ids go to whichever worker is free (bulk.js --only-file, as coord.js); the primary prefers
//    full chunks, the others screens; each worker keeps its own lines, and every line is merged into the Mini's copy,
//    results/<batch>/trials.jsonl (+ meta.json) of this checkout, which is the lab's history and what the dashboard reads
//    (2026-12-29; until then the merged copy lived on the primary, mbp-boss).
// 6. Stops after --max-hours (72) from its first start, on repeated errors, after --stall-minutes (45) with no new
//    fight, or on the stop file; on stopping every worker's arena processes are cleaned (worker-clean.sh).
// Locked files are not changed: this only drives bulk.js and reads score.js.
//
// Situation groups (Talon 2026-12-22; suite.js GROUPS, groups.json): every group is a separate climb with its own
// incumbent (S.groups[g].incumbent), screen (its 50 hardest trials by the reference), medium (its informative trials),
// full (its trials x 3, fulls workers only), exam (its trials on the exam seeds), candidates, filler search (its own
// sigma / coordinate cursor / seen list) and statistics (the same rules, over its own trials). A batch belongs to one
// group (B.group) and is judged only there. Seeds depend only on (seed set, trial, repeat), so any fight of the same
// settings on the same seeds counts in every group it falls in: B.reuse lists batches with the same settings whose
// lines (and their extras') count as B's, and a stage's chunks hold only the trials still missing. The workers are
// shared: nextChunk picks a group by weighted round-robin (stride: the fewest fights handed out per unit of weight;
// weight = what the group's incumbent loses per trial, 1 - its mean full score; --group-weights even = all 1), then
// that group's work in the worker's usual stage order. A state from before the groups is migrated once (migrate()).
// Combining the groups' best setups into RED's fight code is done by hand, outside the loop (lab.js bests).

import { spawn, spawnSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, copyFileSync, renameSync, statSync, unlinkSync } from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { trials, seedOf, spreadScreenTrials, harnessHash, expectedHarnessHash, validateBatch, SUITE, groupNames, groupOf, checkGroups, GROUPS } from './suite.js';
import * as SUITE_MOD from './suite.js';
import { readdirSync } from 'fs';
import { trialScore, trialScores, NORTH } from './score.js';
import { verdict as healthVerdict, arenasAt, trip as healthTrip, STEP_UP_MS } from './health.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '../..');
const argv = { poll: 30, 'max-hours': 72, 'stall-minutes': 45, 'screen-chunk': 25, 'full-chunk': 48, 'screen-margin': 0.01, 'max-waiting': 3, 'max-fulls': 2,
    'medium-chunk': 25, 'max-mediums': 4, 'medium-margin': 0, 'medium-ci-floor': -0.04, 'exam-chunk': 48, 'exam-order': 'interleave', 'medium-baseline-fights': 3, 'group-weights': 'loss', 'fulls-first-until': '2027-01-01T06:48:00Z' };
// fulls-first-until (2026-12-29, Red): until then (the loop's own 240 h stop) the fulls worker takes only full chunks while any
// group has one queued, and a medium passer whose CI reaches 0 is held in waiting-full (a slate's fulls still sends it)
const fullsFirst = () => Date.now() < Date.parse(argv['fulls-first-until']);
const heldFull = (B) => fullsFirst() && B.status === 'waiting-full' && !!B.medium && !(B.medium.ci?.[0] > 0);
// per group: max-waiting, max-fulls, max-mediums apply to each group on its own (every group is its own climb)
// exam-order (2026-12-23): interleave (default) = on the exam worker every other chunk is an exam chunk while exams wait;
// after-fulls starved them (some group always has a full chunk queued, so 81 exam chunks got no machine time); first = exams first
// medium pass: paired mean > medium-margin AND weighted > medium-margin AND the 95% CI's lower bound > medium-ci-floor.
// Why -0.04 and not -0.01: a medium fight's paired difference has sd ~0.33 on these trials (measured 2026-12-22 on
// loop-0015 / loop-0032's full fights vs the reference, same seeds, mid-range trials), so over 300 trials the CI is
// +-0.038; a floor of -0.01 would need a mean of +0.028, about 3x the effects fulls are finding (+0.008..+0.010), and
// would pass a true +0.01 only ~1 time in 6. Waiting-full setups go to the full run best medium first.
for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, ''), v = process.argv[i + 1];
    if (['status', 'test', 'ignore-window', 'dry', 'no-ref-sync', 'plan', 'take-slates'].includes(k)) argv[k] = true;
    else { argv[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v; i++; }
}
const TEST = !!argv.test;
const STATE_DIR = argv['state-dir'] ? path.resolve(String(argv['state-dir'])) : path.join(here, 'results', TEST ? (argv.prefix ? `loop-test-${argv.prefix}` : 'loop-test') : 'loop'); // (--state-dir: a copy, for --plan)
const STOP_FILE = path.join(STATE_DIR, 'stop');
const LEDGER = path.join(STATE_DIR, 'ledger.jsonl');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const PREFIX = TEST ? (argv.prefix ? `looptest-${argv.prefix}` : 'looptest') : 'loop';
const SCREEN_SEED_SET = 'climb-screen-1';
const MEDIUM_SEED_SET = 'climb-medium-1';
const FULL_SEED_SET = 'reference';
const EXAM_SEED_SET = SUITE.exam.seed_set, EXAM_REPEATS = SUITE.exam.repeats ?? 1;
if ([SCREEN_SEED_SET, MEDIUM_SEED_SET, FULL_SEED_SET].includes(EXAM_SEED_SET)) throw new Error('the exam seed set is held out');
mkdirSync(STATE_DIR, { recursive: true });

const TZ = 'America/Phoenix';
const log = (...a) => console.log(new Date().toLocaleString('en-US', { timeZone: TZ, hour12: false }), ...a);
const NS = NORTH();
const REF = NS.difficulty_weighting.reference_batch, MINW = NS.difficulty_weighting.min_weight;
const time_scale = Number(argv['time-scale'] ?? JSON.parse(readFileSync(argv['workers-file'] ? path.resolve(String(argv['workers-file'])) : path.join(here, 'workers.json'), 'utf8')).time_scale ?? 10);
// a worker's own time_scale (workers.json) wins: fighen-vm's x86 bots fall behind at 10x (paired score -0.22 vs mbp-boss), match at 5x

// ---------------- workers ----------------
const WORKERS_FILE = argv['workers-file'] ? path.resolve(String(argv['workers-file'])) : path.join(here, 'workers.json'); // (--workers-file: a test's own workers)
const CFG = JSON.parse(readFileSync(WORKERS_FILE, 'utf8'));
const wanted = (w) => !w.disabled && w.loop !== false && (!argv['only-workers'] || String(argv['only-workers']).split(',').includes(w.name));
let WORKERS = CFG.workers.filter(wanted);
const PRIMARY = CFG.workers.find(w => w.primary && !w.disabled); // (fighen-vm since 2026-12-29)
// lines with no worker stamp are from before the stamps: they were fought on mbp-boss, the primary until it was retired
// (2026-12-29). Never the primary of today.
const LEGACY_WORKER = 'mbp-boss';
const workerNamed = (n) => CFG.workers.find(x => x.name === n && !x.disabled); // (a retired worker is never contacted again)
// "scores_as" (workers.json): that worker's fights score like the named one's (measured on the same fights), so the two
// count as one machine: they pair with each other and share one baseline. Keep a retired worker's entry: its old fights need it.
const classOf = (n) => CFG.workers.find(x => x.name === n)?.scores_as ?? n;
const PATHX = 'export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin;';
const nodeOf = (w) => w.node ?? '/opt/homebrew/opt/node@22/bin/node';
const envOf = (w) => Object.entries({ ARENA_HOME: w.home, ...(w.env ?? {}) }).map(([k, v]) => `export ${k}="${String(v).replace(/^~\//, '$HOME/')}";`).join(' ');

function sh(w, cmd, { timeout = 60000, ok = false, input } = {}) {
    if (w.disabled) throw new Error(`${w.name}: disabled in workers.json: not contacted`);
    const full = `${PATHX} ${cmd}`;
    const r = w.local
        ? spawnSync('/bin/bash', ['-c', `cd "$HOME" && ${full}`], { encoding: 'utf8', timeout, input, maxBuffer: 512 * 1024 * 1024 })
        : spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', w.ssh, full], { encoding: 'utf8', timeout, input, maxBuffer: 512 * 1024 * 1024 });
    if (r.status !== 0 && !ok) throw new Error(`${w.name}: ${cmd.slice(0, 100)}: ${(r.stderr || '').trim().slice(0, 300) || r.error || `exit ${r.status}`}`);
    return (r.stdout || '').trim();
}
const reach = (w) => { try { return sh(w, 'echo up', { timeout: 20000 }) === 'up'; } catch { return false; } };
const rsyncFrom = (w, remote, local) => {
    if (w.disabled) return false;
    mkdirSync(path.dirname(local), { recursive: true });
    const src = w.local ? remote.replace(/^~\//, os.homedir() + '/') : `${w.ssh}:${remote.replace(/^~\//, '')}`;
    const r = spawnSync('rsync', ['-a', '-e', 'ssh -o BatchMode=yes -o ConnectTimeout=10', src, local], { timeout: 120000 });
    return r.status === 0;
};
const wdir = (w) => w.dir; // absolute for the local worker, home-relative over SSH

// ---------------- clock, windows ----------------
const phx = (d = new Date()) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map(x => [x.type, x.value])); return { h: Number(p.hour), m: Number(p.minute), date: `${p.year}-${p.month}-${p.day}` }; };
const nightKey = (d = new Date()) => phx(new Date(d.getTime() - 7 * 3600000)).date; // 22:30..06:30 -> the evening's date
function inWindow(win, d = new Date()) { // "22:30-06:30"
    if (!win) return true;
    const [a, b] = win.split('-').map(s => s.split(':').map(Number)), t = phx(d), x = t.h * 60 + t.m, s = a[0] * 60 + a[1], e = b[0] * 60 + b[1];
    return s <= e ? x >= s && x < e : x >= s || x < e;
}
function windowEnd(win, d = new Date()) { // epoch seconds of the window's next end
    const [, b] = win.split('-').map(s => s.split(':').map(Number)), t = phx(d);
    let mins = (b[0] * 60 + b[1]) - (t.h * 60 + t.m); if (mins <= 0) mins += 1440;
    return Math.floor(d.getTime() / 1000) + mins * 60 - (d.getUTCSeconds());
}

// ---------------- state ----------------
const save = () => { writeFileSync(STATE_FILE + '.tmp', JSON.stringify(S, null, 1)); renameSync(STATE_FILE + '.tmp', STATE_FILE); };
const ledger = (o) => appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n');
// (lab, LAB.md) the events the lab's agents are woken by: slate-accepted, slate-done, full-done, incumbent, reload
const EVENTS = path.join(STATE_DIR, 'events.jsonl');
const event = (o) => appendFileSync(EVENTS, JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n');
const SLATES = path.join(STATE_DIR, 'slates');
let S = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : null;

if (argv.status) {
    if (!S) { console.log('no loop state yet'); process.exit(0); }
    console.log(`started ${S.started}; ${Object.keys(S.batches).length} batches`);
    for (const [g, G] of Object.entries(S.groups ?? {})) console.log(`  group ${g.padEnd(22)} incumbent ${G.incumbent.id} (screen ${G.incumbent.screen_batch}, medium ${G.incumbent.medium_batch ?? G.incumbent.screen_batch}, full ${G.incumbent.full_batch}); sigma ${G.opt.sigma.toFixed(3)}; served ${G.served ?? 0} fights; ${Object.values(S.batches).filter(b => b.group === g).length} batches`);
    if (!S.groups) console.log(`  (no groups yet) incumbent ${S.incumbent.id}`);
    for (const b of Object.values(S.batches)) console.log(`  ${b.id.padEnd(14)} ${String(b.group ?? '-').padEnd(21)} ${b.status.padEnd(15)} parent ${String(b.parent).padEnd(10)} screen ${b.screen ? b.screen.wmean.toFixed(3) : '-'} medium ${b.medium ? `${b.medium.mean.toFixed(3)} w ${b.medium.wmean.toFixed(3)}` : '-'} full ${b.full ? `${b.full.mean.toFixed(3)} [${b.full.ci.map(x => x.toFixed(3)).join(', ')}]` : '-'}  ${b.diff_text ?? ''}`);
    process.exit(0);
}

// ---------------- the reference, difficulty, the screen ----------------
const localRes = (b) => path.join(here, 'results', b, 'trials.jsonl');
const readLines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
// (the reference's fights live here, on the Mini; until 2026-12-29 they were copied from mbp-boss at each start: --no-ref-sync, now a no-op)
const refLines = readLines(localRes(REF));
const refScores = trialScores(refLines, NS);
const weight = (id) => refScores.has(id) ? Math.max(MINW, 1 - refScores.get(id)) : 1;
const ALL = trials();
const ALL_IDS = ALL.map(t => t.trial_id);

// ---------------- the optimizer (no AI) ----------------
const SCHEMA = JSON.parse(readFileSync(path.join(here, 'batch.schema.json'), 'utf8'));
const KNOBS = [];
(function walk(s, at) {
    if (s.type === 'object' && s.properties) { for (const [k, v] of Object.entries(s.properties)) walk(v, [...at, k]); return; }
    KNOBS.push({ path: at, type: s.enum ? 'enum' : s.type, min: s.minimum, max: s.maximum, enum: s.enum });
})(SCHEMA.properties.settings, []);
// (lab) the pieces' options (tests/arena/options/*.json) too, when suite.js has them: allOptions() = core + pieces
if (typeof SUITE_MOD.allOptions === 'function') { KNOBS.length = 0; for (const k of SUITE_MOD.allOptions()) KNOBS.push({ ...k, path: Array.isArray(k.path) ? k.path : String(k.path).split('.') }); }
const get = (o, p) => p.reduce((x, k) => x?.[k], o);
const set = (o, p, v) => { let x = o; for (const k of p.slice(0, -1)) x = x[k] ??= {}; x[p.at(-1)] = v; };
const key = (p) => p.join('.');
function relevant(s, k) { // a knob that does nothing in these settings is not moved
    const p = k.path;
    if (p[0] === 'target' && p[1] === 'weights') return s.target?.method === 'score';
    if (p[0] === 'tactics' && p[2] !== 'on') return get(s, ['tactics', p[1], 'on']) === true;
    if (p[0] === 'reflexes' && ['shield_drop_ms', 'shield_threat_range'].includes(p[1])) return s.reflexes?.shield_block === true;
    return true;
}
let rngState = 0;
const rnd = () => { rngState = (rngState + 0x6D2B79F5) | 0; let t = rngState; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
function move(s, k, dir = 0, sigma = 0.12) {
    const cur = get(s, k.path) ?? k.default;
    if (k.type === 'boolean') return !cur;
    if (k.type === 'enum') { const o = k.enum.filter(x => x !== cur); return o[Math.floor(rnd() * o.length)]; }
    const range = k.max - k.min;
    let d = (dir || (rnd() < 0.5 ? -1 : 1)) * Math.max(0.3, Math.abs(gauss())) * sigma * range;
    let v = cur + d;
    if (v < k.min || v > k.max) v = cur - d; // reflect off a bound
    v = Math.min(k.max, Math.max(k.min, v));
    v = k.type === 'integer' ? Math.round(v) : Math.round(v * 100) / 100;
    if (v === cur) v = Math.min(k.max, Math.max(k.min, cur + (k.type === 'integer' ? 1 : 0.01 * range) * (cur >= k.max ? -1 : 1)));
    if (k.type === 'integer') v = Math.round(v); else v = Math.round(v * 100) / 100;
    return v;
}
function fix(s) { // couplings the code assumes
    const r = s.reflexes;
    if (r.crit_jump_from_ms < r.crit_jump_until_ms + 50) r.crit_jump_from_ms = Math.min(1000, r.crit_jump_until_ms + 50);
    if (r.crit_jump_from_ms > 1000) { r.crit_jump_from_ms = 1000; r.crit_jump_until_ms = Math.min(r.crit_jump_until_ms, 950); }
}
function diffOf(a, b) { const out = []; for (const k of KNOBS) { const x = get(a, k.path), y = get(b, k.path); if (JSON.stringify(x) !== JSON.stringify(y)) out.push({ knob: key(k.path), from: x, to: y }); } return out; }
function propose(parent, G) { // G: the group's climb (S.groups[g]): its sigma, coordinate cursor, seen settings
    for (let attempt = 0; attempt < 200; attempt++) {
        const s = JSON.parse(JSON.stringify(parent));
        const live = KNOBS.filter(k => relevant(parent, k));
        let how;
        if (rnd() < 0.4) { // coordinate search: one knob, both directions in turn, then the next knob
            const c = G.opt.coord; const k = live[c.i % live.length];
            set(s, k.path, move(s, k, c.dir, G.opt.sigma)); how = `coordinate ${key(k.path)} ${c.dir > 0 ? '+' : '-'}`;
            if (c.dir > 0) c.dir = -1; else { c.dir = 1; c.i++; }
        } else { // random perturbation of 1-3 knobs
            const n = rnd() < 0.5 ? 1 : rnd() < 0.6 ? 2 : 3, picked = new Set();
            while (picked.size < Math.min(n, live.length)) picked.add(live[Math.floor(rnd() * live.length)]);
            for (const k of picked) set(s, k.path, move(s, k, 0, G.opt.sigma));
            how = `random ${picked.size}`;
        }
        fix(s);
        const sig = JSON.stringify(s);
        if (G.seen.includes(sig) || !diffOf(parent, s).length) continue;
        G.seen.push(sig);
        return { settings: s, how };
    }
    throw new Error('optimizer: no new candidate in 200 tries');
}

// ---------------- init ----------------
// (groups) which groups this run climbs: every group in groups.json (--groups a,b: only those, for a test)
const GROUP_NAMES = (() => {
    const all = groupNames(); if (!argv.groups) return all;
    const want = String(argv.groups).split(','), bad = want.filter(g => !all.includes(g));
    if (bad.length) throw new Error(`--groups: no group ${bad.join(', ')} (groups.json: ${all.join(', ')})`);
    return all.filter(g => want.includes(g));
})();
{ const c = checkGroups(ALL); if (c.problems.length) throw new Error(`groups.json: ${c.problems.slice(0, 5).join('; ')}`); }
if (!refScores.size) throw new Error(`no reference results in ${localRes(REF)}`);
const FULL_REPEATS = TEST ? 1 : SUITE.repeats;
// (lab) a medium list: not in the screen; the reference's mean on it between 0.1 and 0.9 (it can move either way);
// round-robin over the scenarios (suite order), inside each the highest difficulty weight (lowest reference mean)
// first, ties by trial_id; up to --medium-size (300; --test 2). (groups) Over the group's own trials, not in its own
// screen. Picked once and kept in the state (S.groups[g].medium_ids).
function pickMedium(pool, screenIds, n) {
    const screen = new Set(screenIds), by = new Map();
    for (const t of pool) {
        const m = refScores.get(t.trial_id);
        if (screen.has(t.trial_id) || m === undefined || !(m > 0.1 && m < 0.9)) continue;
        by.set(t.scenario, [...(by.get(t.scenario) ?? []), t.trial_id]);
    }
    const lists = [...by.values()].map(l => l.sort((a, b) => (weight(b) - weight(a)) || (a < b ? -1 : a > b ? 1 : 0)));
    const out = [];
    for (let i = 0; out.length < n; i++) { let any = false; for (const l of lists) if (i < l.length && out.length < n) { out.push(l[i]); any = true; } if (!any) break; }
    return out;
}
// (groups) a group's trial lists: screen = its 50 hardest by the reference spread over its enemy kinds (suite.js
// spreadScreenTrials: an even share per kind, the hardest inside each), medium = pickMedium over the group, full = all
// its trials (--test: 2), exam = its full trials. Kept in the state once picked; a state picked by an older rule
// (S.groups[g].screen_pick !== SCREEN_PICK) gets a new screen and medium (respread()).
const SCREEN_PICK = 'spread-by-enemy-1'; // Talon 2026-12-22: the plain 50 hardest were lopsided (flyers all wither)
// (2026-12-28) screen floor: in the groups named by --screen-floor-groups (default archers, archers-bow; "all" or "none")
// the screen skips trials the reference scores under --screen-floor (0.1), as the medium's 0.1-0.9 rule: the archers'
// 50 hardest were 49 no-gear fights everyone scores ~0.02 on, so a screen there was noise. Same spread over the enemy
// kinds, the hardest eligible inside each (unscored trials stay eligible). A group whose rule changes gets its new
// screen and medium through respread() at the loop's start (pickOf(g) is its screen_pick tag).
const SCREEN_FLOOR = Number(argv['screen-floor'] ?? 0.1);
const FLOOR_GROUPS = (() => { const v = String(argv['screen-floor-groups'] ?? 'archers,archers-bow'); return v === 'all' ? null : v === 'none' ? [] : v.split(','); })();
const floorOn = (g) => SCREEN_FLOOR > 0 && (FLOOR_GROUPS === null || FLOOR_GROUPS.includes(g));
const pickOf = (g) => floorOn(g) ? `${SCREEN_PICK}+floor${SCREEN_FLOOR}` : SCREEN_PICK;
function groupLists(g, saved) {
    const pool = ALL.filter(t => groupOf(t.trial_id) === g), ids = pool.map(t => t.trial_id);
    const keep = saved?.screen_ids && saved.screen_pick === pickOf(g);
    let screen = keep ? saved.screen_ids : null;
    const eligible = floorOn(g) ? pool.filter(t => !refScores.has(t.trial_id) || refScores.get(t.trial_id) >= SCREEN_FLOOR) : pool;
    if (!screen) { screen = spreadScreenTrials(eligible, refScores, SUITE.screen_size).map(t => t.trial_id); if (TEST) screen = screen.slice(0, argv['screen-size'] ?? 2); }
    const full = TEST ? (saved?.full_ids ?? ids.filter(id => refScores.has(id) && !screen.includes(id)).slice(0, argv['full-size'] ?? 2)) : ids;
    const medium = (keep ? saved?.medium_ids : null) ?? pickMedium(pool, screen, argv['medium-size'] ?? (TEST ? 2 : 300));
    return { screen, medium, full, exam: full };
}
const seedSetsOf = (L) => ({
    screen: new Set(L.screen.map(id => seedOf(SCREEN_SEED_SET, id, 0))),
    medium: new Set(L.medium.map(id => seedOf(MEDIUM_SEED_SET, id, 0))),
    full: new Set(L.full.flatMap(id => [...Array(FULL_REPEATS).keys()].map(r => seedOf(FULL_SEED_SET, id, r)))),
    exam: new Set(L.exam.flatMap(id => [...Array(EXAM_REPEATS).keys()].map(r => seedOf(EXAM_SEED_SET, id, r)))),
});
const GR = {}; // group -> {screen, medium, full, exam (trial ids), seeds: {screen, medium, full, exam}}
for (const g of GROUP_NAMES) { GR[g] = groupLists(g, S?.groups?.[g]); GR[g].seeds = seedSetsOf(GR[g]); }
// batches from before the groups (no B.group) keep the overall lists they were made with
const LEG = { screen: S?.screen_ids ?? [], medium: S?.medium_ids ?? [], full: TEST ? (S?.full_ids ?? []) : ALL_IDS, exam: TEST ? (S?.full_ids ?? []) : ALL_IDS };
LEG.seeds = seedSetsOf(LEG);
const listsOf = (g) => g ? GR[g] ?? (() => { throw new Error(`group ${g} is not climbed in this run`); })() : LEG;
const idsOf = (stage, g) => listsOf(g)[stage];
const seedsOf = (stage, g) => listsOf(g).seeds[stage];
// any seed the loop runs (progress counts): every group's and the overall lists'
const ANY_SEEDS = new Set([LEG, ...Object.values(GR)].flatMap(L => [...L.seeds.screen, ...L.seeds.medium, ...L.seeds.full]));
const refDoc = JSON.parse(readFileSync(path.join(here, 'batches', `${REF}.json`), 'utf8'));
const now = () => new Date().toISOString();
function writeBatch(id, settings, parent, note, extra = {}) {
    const doc = { batch: id, note, settings, _meta: { loop: PREFIX, parent, created: now(), ...extra } };
    const errs = validateBatch(doc);
    if (errs.length) throw new Error(`${id}: ${errs.join('; ')}`);
    writeFileSync(path.join(here, 'batches', `${id}.json`), JSON.stringify(doc, null, 1) + '\n');
}
const nextId = () => `${PREFIX}-${String(S.next++).padStart(4, '0')}`;
function chunksOf(ids, size) { const out = []; for (let i = 0; i < ids.length; i += size) out.push({ n: out.length, ids: ids.slice(i, i + size), state: 'queued', round: 0 }); return out; }
const sigOf = (settings) => JSON.stringify(SUITE_MOD.withOptionDefaults ? SUITE_MOD.withOptionDefaults(settings) : settings);
// (groups) batches whose fights count as a new batch's: the same settings (option defaults filled in), not an extra or
// an exam job; a retest (the Tester's "retest": true) reuses nothing
function reuseFor(settings, self) {
    const sig = sigOf(settings);
    return Object.values(S.batches).filter(x => x.id !== self && x.settings && !x.extra_of && !x.exam_of && sigOf(x.settings) === sig).map(x => x.id);
}
// the trials of a stage the batch still lacks (its lines + its extras' + its reused batches'); full: on the fulls workers only
function missingIds(b, stage, g) {
    const lines = linesOf(b).filter(l => stage !== 'full' || !FULL_W.length || FULL_W.includes(workerOf(l)));
    const have = new Set(lines.map(lineKey));
    return [...new Set(expectedKeys(stage, g).filter(k => !have.has(k)).map(k => k.split('|').slice(0, 5).join('|')))];
}
// a stage's chunks: only the missing trials; none missing -> the stage is under way at once (judged at the next tick)
function stageChunks(B, stage) { const ids = B.reuse?.length ? missingIds(B.id, stage, B.group) : idsOf(stage, B.group); return { chunks: chunksOf(ids, argv[`${stage}-chunk`]), ...(ids.length < idsOf(stage, B.group).length ? { reused: idsOf(stage, B.group).length - ids.length } : {}) }; }
const RUNNING_OF = { screen: 'screening', medium: 'medium-running', full: 'full-running' };
function startStage(B, stage, queuedStatus) {
    B.stages[stage] = stageChunks(B, stage);
    B.status = B.stages[stage].chunks.length ? queuedStatus : RUNNING_OF[stage];
}
function newBatch(id, settings, parent, how, extra = {}) {
    const g = extra.group; if (!g) throw new Error(`${id}: a batch needs its group`);
    const d = diffOf(S.batches[parent]?.settings ?? (parent === S.groups[g].incumbent.id ? S.groups[g].incumbent.settings : refDoc.settings), settings);
    const diff_text = d.map(x => `${x.knob} ${x.from} -> ${x.to}`).join('; ');
    const reuse = extra.retest ? [] : reuseFor(settings, id);
    writeBatch(id, settings, parent, `loop candidate, group ${g} (parent ${parent}): ${diff_text || 'the reference settings'}`, { how, group: g });
    const { retest, ...rest } = extra;
    S.batches[id] = { id, parent, settings, diff: d, diff_text, how, ...rest, ...(reuse.length ? { reuse } : {}), status: 'screen-queued', created: now(), stages: {} };
    startStage(S.batches[id], 'screen', 'screen-queued');
    S.groups[g].made = (S.groups[g].made ?? 0) + 1;
    ledger({ event: 'created', batch: id, group: g, parent, how, diff: d, ...(reuse.length ? { reuse } : {}) });
}
const newGroupState = (g, inc) => ({ incumbent: { ...JSON.parse(JSON.stringify(inc)), since: inc.since ?? now() }, screen_ids: GR[g].screen, medium_ids: GR[g].medium, screen_pick: pickOf(g), ...(TEST ? { full_ids: GR[g].full } : {}),
    opt: { sigma: 0.12, coord: { i: 0, dir: 1 } }, seen: [sigOf(inc.settings)], served: 0, made: 0, created: now() });
if (!S) {
    rngState = 20261221;
    S = { started: now(), test: TEST, groups_version: GROUPS.groups_version, screen_seed_set: SCREEN_SEED_SET, full_seed_set: FULL_SEED_SET, medium_seed_set: MEDIUM_SEED_SET,
        next: Math.max(0, Math.floor(Number(argv['first-id'])) || 0), rng: rngState, batches: {}, groups: {}, nights: {}, errors: 0, fights_seen: 0, last_progress: Date.now() };
    // one baseline: the reference's settings on the screen seeds of every group's screen (the groups' first incumbent screen)
    const union = [...new Set(GROUP_NAMES.flatMap(g => GR[g].screen))];
    S.screen_ids = union; // (lab.js smoke picks its trials from here)
    const base = nextId();
    S.batches[base] = { id: base, parent: REF, settings: refDoc.settings, diff: [], diff_text: '', how: 'baseline', status: 'screen-queued', created: now(), baseline: true, baseline_ids: union,
        stages: { screen: { chunks: chunksOf(union, argv['screen-chunk']) } } };
    writeBatch(base, refDoc.settings, REF, `loop baseline: the reference's settings on the loop's screen seeds (${SCREEN_SEED_SET}), every group's screen`, { how: 'baseline' });
    for (const g of GROUP_NAMES) S.groups[g] = newGroupState(g, { id: REF, screen_batch: base, full_batch: REF, settings: refDoc.settings });
    ledger({ event: 'start', groups: GROUP_NAMES, screen_seed_set: SCREEN_SEED_SET, full_seed_set: FULL_SEED_SET, incumbent: REF, test: TEST });
    save();
}
rngState = S.rng;
// what this loop's code understands (lab.js refuses a slate field the running loop would drop): 2026-12-28 retest_baseline
S.features = ['retest-baseline', 'screen-floor', 'fulls-moved'];
const spread = (ids) => { const c = {}; for (const id of ids) { const k = id.split('|')[0]; c[k] = (c[k] ?? 0) + 1; } return c; };
log(`loop ${TEST ? '(TEST) ' : ''}started ${S.started}; groups ${GROUP_NAMES.map(g => `${g} (screen ${GR[g].screen.length}, medium ${GR[g].medium.length}, full ${GR[g].full.length} x ${FULL_REPEATS})`).join('; ')}; ` +
    `seed sets ${SCREEN_SEED_SET} / ${MEDIUM_SEED_SET} / ${FULL_SEED_SET}; workers ${WORKERS.map(w => `${w.name}:${w.arenas}`).join(' ')}; reference ${refLines.length} fights${S.groups ? '' : '; groups not set up yet: migrating this state'}`);
if (argv.dry) {
    for (const g of GROUP_NAMES) {
        const L = GR[g], G = S.groups?.[g] ?? { opt: { sigma: 0.12, coord: { i: 0, dir: 1 } }, seen: [] }, inc = S.groups?.[g]?.incumbent ?? S.incumbent;
        console.log(`${g}: ${ALL.filter(t => groupOf(t.trial_id) === g).length} trials; screen ${L.screen.length} ${JSON.stringify(spread(L.screen))}; medium ${L.medium.length}${S.groups?.[g] ? ' (from the state)' : ' (would be picked now)'} ${JSON.stringify(spread(L.medium))}; full ${L.full.length} x ${FULL_REPEATS}`);
        console.log(`   incumbent ${inc.id}; medium reference means ${L.medium.length ? `${Math.min(...L.medium.map(id => refScores.get(id))).toFixed(3)}..${Math.max(...L.medium.map(id => refScores.get(id))).toFixed(3)}` : '-'}; medium in its screen: ${L.medium.filter(id => L.screen.includes(id)).length}`);
        const G2 = JSON.parse(JSON.stringify(G));
        for (let i = 0; i < 2; i++) { const c = propose(inc.settings, G2); console.log('   ', c.how, JSON.stringify(diffOf(inc.settings, c.settings))); }
    }
    process.exit(0);
}
// ---------------- code on the workers ----------------
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const COMMIT = git('rev-parse', 'HEAD');
const HH = harnessHash();
if (HH !== expectedHarnessHash()) throw new Error(`harness_hash ${HH} != harness.lock: a locked file changed`);
function pushCode(w) {
    const target = w.local ? w.dir : `${w.ssh}:${w.dir}`;
    execFileSync('git', ['push', '-q', '-f', target, `HEAD:refs/heads/coord-run`], { cwd: repo, stdio: 'pipe' });
    sh(w, `cd ${wdir(w)} && git checkout -q -- tests/arena/harness.lock 2>/dev/null; git checkout -q --detach ${COMMIT}`, { timeout: 120000 });
    const hh = sh(w, `cd ${wdir(w)} && ${nodeOf(w)} -e "import('./tests/arena/suite.js').then(m=>console.log(m.harnessHash()))"`);
    if (hh !== HH) throw new Error(`${w.name}: harness_hash ${hh} != ${HH}`);
    if (w.ephemeral) { // (fighen-vm) a VM rebuilt every night from a base image with node_modules installed: same package.json + patches?
        const d = sh(w, `cd ${wdir(w)} && ${envOf(w)} s=$(cat package.json patches/* | sha256sum | cut -c1-16); [ "$(cat "$ARENA_HOME/deps.stamp" 2>/dev/null)" = "$s" ] && echo same || echo "changed $s"`);
        if (d !== 'same') throw new Error(`${w.name}: package.json / patches changed since its base image (${d}): rebuild the image (red-arena-build.sh on the host)`);
    }
}
// (fighen-vm) an ephemeral worker (a VM deleted every morning, a fresh one from the base image every night) gets the
// loop's commit again whenever its checkout is not on it, checked before each chunk.
function ensureCode(w) {
    if (!w.ephemeral) return;
    const head = sh(w, `cd ${wdir(w)} && git rev-parse HEAD`, { ok: true, timeout: 30000 });
    if (head === COMMIT) return;
    log(`${w.name}: checkout at ${head.slice(0, 7) || '?'} (a fresh VM?): pushing ${COMMIT.slice(0, 7)}`);
    pushCode(w); stopWorker(w, 'fresh code');
}
const cleanCmd = (w) => `cd ${wdir(w)} && ${envOf(w)} tests/arena/worker-clean.sh`;
function stopWorker(w, why) { log(`${w.name}: stopping arenas (${why})`); try { sh(w, cleanCmd(w), { ok: true, timeout: 120000 }); } catch (e) { log(`${w.name}: clean failed: ${e.message}`); } }

// ---------------- gates ----------------
function memOf(w) {
    const out = sh(w, `memory_pressure | tail -1; sysctl -n vm.swapusage`, { timeout: 30000 });
    const free = Number((/(\d+)%/.exec(out) || [])[1]), swap = Number((/used = ([\d.]+)M/.exec(out) || [])[1]);
    return { free, swap };
}
function gate(w, busy = false) { // busy: a chunk runs there (memory is then the guard's job, at its own limits)
    const night = nightKey();
    if (!reach(w)) return { open: false, why: 'unreachable' };
    if (w.guard?.latch) { // a memory / swap trip tonight keeps this worker off until tomorrow night
        const t = tripOf(w);
        if (t && /memory|swap/.test(t.reason) && nightKey(new Date(t.at)) === night) { const k = `${w.name}|${night}`; S.nights[k] = { ...(S.nights[k] ?? {}), tripped: t.reason }; }
    }
    if (w.window && !argv['ignore-window'] && !inWindow(w.window)) return { open: false, why: `outside ${w.window}` };
    const n = S.nights[`${w.name}|${night}`];
    if (n?.tripped && w.guard?.latch) return { open: false, why: `guard tripped tonight (${n.tripped}): not restarted until tomorrow night` };
    // before a chunk; with host_gate.while_running also during one (2026-12-28: the forge builder's simulators took mbp-boss
    // from load 12 to 900 minutes into full chunks; fights died in seconds): two closed reads in a row hand the chunk back
    // (2026-12-29) w.host_ok_at: the last read under the limits; fights that ended after it on a chunk handed back for the
    // host are voided (voidRun), since the overload began somewhere after that read
    if (w.host_gate && (!busy || w.host_gate.while_running)) {
        const h = hostGate(w); w.host_closed = h.open ? 0 : (w.host_closed ?? 0) + 1;
        if (h.open) w.host_ok_at = Date.now();
        if (!h.open && (!busy || w.host_closed >= 2)) return { ...h, host: true };
    }
    if (w.health) { // production's own health there (health.js): slow = its chunk is handed back, the fights since the last good read voided
        const h = healthOf(w), hold = S.health?.[w.name]?.hold_until;
        w.health_bad = h.bad ?? 0; if (h.ok_at) w.health_ok_at = Date.parse(h.ok_at);
        if (!h.open) return { ...h, health: !h.stale };
        if (!busy && hold > Date.now()) return { open: false, health: true, why: `resting until ${new Date(hold).toISOString()} after repeated slow spells` };
    }
    try {
        // 'ac' (Talon 2026-12-29: fighen-mac runs all day under the CPU cap): like 'idle' without the no-input rule
        if (w.gate === 'idle' || w.gate === 'ac') {
            const out = sh(w, `ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'; pmset -g batt | head -1; memory_pressure | tail -1`, { timeout: 20000 });
            const [idle, batt, mem] = out.split('\n');
            const why = [];
            if (!/AC Power/.test(batt)) why.push('on battery');
            if (w.gate === 'idle' && !(Number(idle) > (w.min_idle_s ?? 600))) why.push(`in use (idle ${idle}s)`);
            const free = Number((/(\d+)%/.exec(mem) || [])[1]);
            if (!(free >= (w.min_free_pct ?? 40))) why.push(`memory free ${free}%`);
            return { open: !why.length, why: why.join(', ') };
        }
        if (w.guard?.start_free_pct && !busy) {
            const m = memOf(w);
            if (!(m.free >= w.guard.start_free_pct)) return { open: false, why: `memory free ${m.free}% < ${w.guard.start_free_pct}% to start` };
            const base = n?.swap_base;
            if (base !== undefined && w.guard.swap_mb && m.swap - base > w.guard.swap_mb) return { open: false, why: `swap ${m.swap} MB (was ${base})` };
        }
        if (w.min_free_pct && w.gate !== 'idle') { const m = memOf(w); if (!(m.free >= w.min_free_pct)) return { open: false, why: `memory free ${m.free}%` }; }
    } catch (e) { return { open: false, why: 'unreachable' }; }
    return { open: true };
}
// (fighen-vm) a VM on a shared host: no new chunk while the HOST's 1-min load average is over host_gate.max_load1 or
// its MemAvailable under host_gate.min_avail_mb (read over SSH from the Mini: /proc/loadavg, /proc/meminfo).
// (mbp-boss, 2026-12-27) os: "mac" reads sysctl vm.loadavg instead, and max_other_cpu with other_users gates on the summed
// %CPU of those users' processes (the forge builder's iOS Simulator runs took ~510% and bot fights died in seconds:
// screens 20:00-22:30Z that day were biased low). A gate only holds back the next chunk; a running chunk finishes.
function hostGate(w) {
    const g = w.host_gate, mac = g.os === 'mac';
    const cmd = mac ? 'sysctl -n vm.loadavg; ps -Ao user=,pcpu=' : `cat /proc/loadavg; grep MemAvailable /proc/meminfo${g.vm_cgroup ? `; echo "cpu.max $(cat ${g.vm_cgroup}/cpu.max)"` : ''}`;
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', g.ssh, cmd], { encoding: 'utf8', timeout: 30000 });
    const outp = r.stdout || '';
    const load = mac ? Number((/\{?\s*([\d.]+)/.exec(outp) || [])[1]) : Number(outp.split(/\s+/)[0]);
    const avail = mac ? undefined : Math.round(Number((/MemAvailable:\s+(\d+)/.exec(outp) || [])[1]) / 1024);
    if (r.status !== 0 || !Number.isFinite(load) || (!mac && !Number.isFinite(avail))) return { open: false, why: `host ${g.ssh} not read` };
    let other;
    if (mac && g.max_other_cpu !== undefined) {
        const users = new Set(g.other_users ?? []);
        other = Math.round(outp.split('\n').slice(1).map(l => l.trim().split(/\s+/)).filter(([u, c]) => users.has(u) && Number.isFinite(+c)).reduce((s, [, c]) => s + +c, 0));
    }
    // (fighen-vm, 2026-12-29) vm_cgroup + min_vm_cpus: the CPUs the host's cap (red-arena-cpucap: 60% of fighen, less when
    // others work, so the whole machine stays under 80%) leaves the VM now; too few and the bots fall behind the clock
    const q = g.vm_cgroup ? /cpu\.max (\d+) (\d+)/.exec(outp) : null, vm_cpus = q ? +(q[1] / q[2]).toFixed(1) : undefined;
    w.host_seen = { load, avail_mb: avail, other_cpu: other, vm_cpus };
    const why = [];
    if (g.max_load1 !== undefined && load > g.max_load1) why.push(`host load ${load} > ${g.max_load1}`);
    if (g.min_avail_mb !== undefined && avail < g.min_avail_mb) why.push(`host memory available ${avail} MB < ${g.min_avail_mb}`);
    if (other !== undefined && other > g.max_other_cpu) why.push(`${[...(g.other_users ?? [])].join('/')} using ${other}% CPU > ${g.max_other_cpu}%`);
    if (vm_cpus !== undefined && g.min_vm_cpus !== undefined && vm_cpus < g.min_vm_cpus) why.push(`the host's cap leaves ${vm_cpus} CPUs < ${g.min_vm_cpus}`);
    return { open: !why.length, why: why.join(', ') };
}
// ---------------- production health (health.js; Talon 2026-12-30) ----------------
const healthFile = (w) => path.join(STATE_DIR, `health-${w.name}.json`);
const healthProcs = new Map(); // worker name -> its health.js, over SSH; it ends when this loop does (its stdin closes)
function healthOf(w) {
    if (!healthProcs.has(w.name)) {
        const p = spawn('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', w.ssh, `${PATHX} ${envOf(w)} exec '${process.execPath}' '${path.join(here, 'health.js')}' --out '${healthFile(w)}' --log '${path.join(STATE_DIR, 'health.jsonl')}' --clean '${wdir(w)}/tests/arena/worker-clean.sh'`], { stdio: ['pipe', 'ignore', 'inherit'] });
        healthProcs.set(w.name, p);
        const gone = (why) => { if (healthProcs.get(w.name) === p) { healthProcs.delete(w.name); if (!stopping) log(`${w.name}: health check ended (${why}): started again at the next poll`); } };
        p.on('exit', (c, s) => gone(s ?? c)); p.on('error', (e) => gone(e.message)); p.stdin.on('error', () => {});
    }
    let h = null; try { h = JSON.parse(readFileSync(healthFile(w), 'utf8')); } catch {}
    return healthVerdict(h);
}
const arenasOf = (w) => w.health ? arenasAt(w.health.steps, S.health?.[w.name]?.step, w.arenas) : w.arenas;
function stepArenas(w, by, why) { // by 1: a trip; -1: 6 h without one (back to the reference's own count)
    const st = (S.health ??= {})[w.name] ??= { step: 0 }, was = arenasOf(w);
    if (by > 0) Object.assign(st, healthTrip(st, w.health.steps)); else Object.assign(st, { step: Math.max(0, st.step + by), at: Date.now() });
    if (by > 0 && st.hold_until) { why += '; resting 2 h'; }
    log(`${w.name}: ${was} -> ${arenasOf(w)} arenas (${why})`); ledger({ event: 'arenas', worker: w.name, from: was, to: arenasOf(w), hold_until: st.hold_until ?? null, why });
}
function guardEnv(w) {
    const g = w.guard ?? {}, e = [];
    if (g.min_free_pct) e.push(`GUARD_MIN_FREE=${g.min_free_pct}`);
    if (g.swap_mb) { e.push(`GUARD_SWAP_MB=${g.swap_mb}`); const b = S.nights[`${w.name}|${nightKey()}`]?.swap_base; if (b !== undefined) e.push(`GUARD_SWAP_BASE_MB=${Math.round(b)}`); }
    if (w.window && !argv['ignore-window']) e.push(`GUARD_UNTIL=${windowEnd(w.window)}`);
    if (w.gate === 'idle' || w.gate === 'ac') e.push('GUARD_IDLE=1');
    if (w.gate === 'ac') e.push('GUARD_INPUT=0');
    e.push(`GUARD_IDLE_MIN=${g.idle_min ?? 15}`);
    return e.join(' ');
}

// ---------------- chunks ----------------
const resDir = (w, b) => `${wdir(w)}/tests/arena/results/${b}`;
const running = new Map(); // worker name -> { started: the pool's start, backlog: fights no arena has yet, jobs: [{ id, batch, stage, n, started }] }
function startChunk(w, b, stage, c) {
    const B = S.batches[b];
    const doc = readFileSync(path.join(here, 'batches', `${b}.json`), 'utf8');
    sh(w, `cat > ${wdir(w)}/tests/arena/batches/${b}.json`, { input: doc });
    const rel = `tests/arena/results/${b}`, f = `${rel}/chunk-${stage}-${c.n}.txt`;
    const ids = c.ids.map(x => `'${x}'`).join(' ');
    // bulk.js knows two stages: a medium chunk is a screen-stage run on the medium seed set; an exam chunk is --exam
    // (its own seeds from suite.json, results to exam.jsonl, plan-exam.json); the chunk file names the trials
    const seeds = stage === 'exam' ? ' --exam' : ` --seed-set ${{ screen: SCREEN_SEED_SET, medium: MEDIUM_SEED_SET, full: FULL_SEED_SET }[stage]}`;
    const gB = B.group ?? (B.extra_of ? S.batches[B.extra_of]?.group : null) ?? null; // an extra / exam job of a group batch: that group's plan
    const planSize = B.baseline && stage === 'screen' ? (B.baseline_ids ?? LEG.screen).length : B.exam_of || B.extra_of ? B.stages[stage].chunks.reduce((n, x) => n + x.ids.length, 0) * (stage === 'full' ? FULL_REPEATS : stage === 'exam' ? EXAM_REPEATS : 1)
        : { screen: idsOf('screen', gB).length, medium: idsOf('medium', gB).length, full: idsOf('full', gB).length * FULL_REPEATS, exam: idsOf('exam', gB).length * EXAM_REPEATS }[stage];
    const kind = TEST ? ' --kind test' : stage === 'exam' ? ' --kind exam' : '';
    // the Mini's night: its swap baseline, taken before its first arena of the night
    if (w.guard?.swap_mb) { const k = `${w.name}|${nightKey()}`; S.nights[k] ??= {}; if (S.nights[k].swap_base === undefined) S.nights[k].swap_base = memOf(w).swap; }
    const cur = running.get(w.name), id = `${b}-${stage}-${c.n}-${Date.now()}`;
    const planned = `${rel}/plan-${stage === 'exam' ? 'exam' : stage === 'full' ? 'full' : 'screen'}.json`;
    // bulk.js with no workers of its own only plans: it checks the harness, picks the seeds and writes meta.json and the plan
    const bulk = `${nodeOf(w)} "$PWD/tests/arena/bulk.js" --batch ${b} --stage ${stage === 'full' ? 'full' : 'screen'} --only-file ${f} --workers 0 ` +
        `--time-scale ${w.time_scale ?? time_scale}${seeds}${stage === 'full' ? ` --repeats ${FULL_REPEATS}` : ''} --plan-size ${planSize}${kind}`;
    const job = `const fs=require('fs'),[id,batch,plan,out,settings,dir]=process.argv.slice(1),p=require('path').resolve;fs.writeFileSync(dir+'/jobs/'+id+'.tmp',JSON.stringify({id,batch,plan:JSON.parse(fs.readFileSync(plan,'utf8')),out:p(out),settings:p(settings)}));fs.renameSync(dir+'/jobs/'+id+'.tmp',dir+'/jobs/'+id+'.json')`;
    const alive = `{ [ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null; }`;
    // a pool that ended with chunks in hand is the next poll's to sort out (its guard-trip.json must survive until then)
    const first = cur ? `${alive} || { echo "the pool ended" >&2; exit 9; }`
        : `if ${alive}; then echo "a pool the loop does not know is running" >&2; exit 8; fi; rm -rf "$ARENA_HOME/pool"; rm -f "$ARENA_HOME/guard-trip.json"`;
    const start = cur ? 'true' : `(POOL_FIRST_SLOT=${w.first_slot ?? 1} POOL_MAX_SLOTS=${w.arenas} nohup ${nodeOf(w)} "$PWD/tests/arena/pool.js" > "$ARENA_HOME/pool.log" 2>&1 & echo $! > "$ARENA_HOME/loop-bulk.pid") && sleep 1 && ` +
        `( [ -f "$ARENA_HOME/loop-guard.pid" ] && kill $(cat "$ARENA_HOME/loop-guard.pid") 2>/dev/null; true ) && ` +
        `(nohup env ${guardEnv(w)} tests/arena/worker-guard.sh > /dev/null 2>&1 &) && ` +
        (w.caffeinate ? `(nohup caffeinate -i -w $(cat "$ARENA_HOME/loop-bulk.pid") >/dev/null 2>&1 & echo $! > "$ARENA_HOME/loop-caff.pid"); ` : '') + 'true';
    sh(w, `cd ${wdir(w)} && ${envOf(w)} ${first}; mkdir -p ${rel} "$ARENA_HOME/pool/jobs" && printf '%s\\n' ${ids} > ${f} && rm -f ${planned} && ` +
        `(tests/arena/server.sh status | grep -q '^running' || tests/arena/server.sh start >> ${rel}/loop-${w.name}.log 2>&1) && ` +
        `{ ${bulk} >> ${rel}/loop-${w.name}.log 2>&1; [ -s ${planned} ]; } && echo ${arenasOf(w)} > "$ARENA_HOME/pool/arenas" && ` +
        `${nodeOf(w)} -e "${job}" ${id} ${b} ${planned} ${rel}/${stage === 'exam' ? 'exam' : 'trials'}.jsonl tests/arena/batches/${b}.json "$ARENA_HOME/pool" && ${start}`, { timeout: 240000 });
    c.state = 'running'; c.worker = w.name; c.started = now(); c.merged = false;
    B.workers = [...new Set([...(B.workers ?? []), w.name])];
    if (stage === 'screen' && B.status === 'screen-queued') B.status = 'screening';
    if (stage === 'medium' && B.status === 'medium-queued') { B.status = 'medium-running'; B.medium_started ??= now(); }
    if (stage === 'full' && B.status === 'full-queued') { B.status = 'full-running'; B.full_started ??= now(); }
    const fights = c.ids.length * (stage === 'full' ? FULL_REPEATS : stage === 'exam' ? EXAM_REPEATS : 1), R = cur ?? { started: Date.now(), backlog: 0, jobs: [] };
    R.jobs.push({ id, batch: b, stage, n: c.n, started: Date.now() }); R.backlog += fights; running.set(w.name, R);
    (S.exam_turn ??= {})[w.name] = stage === 'exam'; // --exam-order interleave: what this worker ran last
    // (groups) the fair share: fights handed out per group (its batches, their extras and exam jobs)
    const sg = groupOfBatch(B); if (sg && S.groups[sg]) S.groups[sg].served = (S.groups[sg].served ?? 0) + fights;
    log(`${w.name}: ${b}${sg ? ` [${sg}]` : ''} ${stage} chunk ${c.n} (${c.ids.length} trials${stage === 'full' ? ` x ${FULL_REPEATS}` : ''}) on ${arenasOf(w)} arenas`);
}
// the worker's pool: { alive, done: ids of finished jobs, unassigned: fights no arena has taken yet }
function poolOf(w) {
    const [alive, status, ...done] = sh(w, `${envOf(w)} [ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo yes || echo no; cat "$ARENA_HOME/pool/status.json" 2>/dev/null || printf '{}'; echo; ls "$ARENA_HOME/pool/done" 2>/dev/null || true`, { timeout: 20000 }).split('\n');
    let st = {}; try { st = JSON.parse(status); } catch {}
    return { alive: alive === 'yes', unassigned: st.unassigned, done: new Set(done.map(x => x.trim()).filter(x => x.endsWith('.json')).map(x => x.slice(0, -5))) };
}
const chunkOf = (j) => S.batches[j.batch].stages[j.stage].chunks[j.n];
// every chunk the worker has goes back to the queue; what it already fought of them is kept (merge, and run.js / pool.js skip it)
function handBack(w, why) {
    const cur = running.get(w.name); if (!cur) return [];
    for (const j of cur.jobs) { chunkOf(j).state = 'queued'; try { S.batches[j.batch].exam_of ? mergeExam(j.batch) : merge(j.batch); } catch (e) { log(`${j.batch}: merge failed: ${e.message.split('\n')[0]}`); } }
    running.delete(w.name);
    log(`${w.name}: ${cur.jobs.map(j => `${j.batch} ${j.stage} chunk ${j.n}`).join(', ') || 'nothing'} handed back (${why})`);
    return cur.jobs;
}
const tripOf = (w) => { try { const t = sh(w, `${envOf(w)} cat "$ARENA_HOME/guard-trip.json" 2>/dev/null || true`, { timeout: 20000 }); return t ? JSON.parse(t) : null; } catch { return null; } };

// ---------------- results: pull, merge into the primary, score ----------------
// a line is one fight: when it ended, which trial, which arena (the same trial and seed may run on two machines, and
// the primary's copy holds every worker's lines); each line is stamped with the worker that ran it
const lineId = (r) => `${r.at}|${r.trial_id}|${r.slot}`;
const lineKey = (r) => `${r.trial_id}|${r.seed}|${r.repeat}`;
// (2026-12-30, Talon: real time) a sped-up fight counts as another machine's (studio@5x), so it never pairs with one at 1x
const workerOf = (r) => classOf(r.worker ?? LEGACY_WORKER) + ((r.time_scale ?? 1) === 1 ? '' : `@${r.time_scale}x`);
const writeLines = (f, ls) => { writeFileSync(f + '.tmp', ls.map(l => JSON.stringify(l)).join('\n') + (ls.length ? '\n' : '')); renameSync(f + '.tmp', f); }; // (this copy is the history: never half-written)
function merge(b) {
    const B = S.batches[b], union = new Map();
    for (const l of readLines(localRes(b))) union.set(lineId(l), l);
    for (const wn of B.workers ?? []) {
        const w = workerNamed(wn); if (!w) continue; // retired or removed: its lines are here already
        const local = path.join(STATE_DIR, 'pull', wn, `${b}.jsonl`);
        if (!rsyncFrom(w, `${resDir(w, b)}/trials.jsonl`, local)) continue;
        for (const l of readLines(local)) if (!union.has(lineId(l))) union.set(lineId(l), { ...l, worker: l.worker ?? wn });
    }
    const all = [...union.values()].filter(l => !voided(b, l)); // (2026-12-29) a voided fight never comes back from a stale copy
    S.counts ??= {}; S.counts[b] = all.filter(l => ANY_SEEDS.has(l.seed)).length;
    mkdirSync(path.dirname(localRes(b)), { recursive: true });
    writeLines(localRes(b), all);
    if (all.length) batchMeta(b);
    return all;
}
// (2026-12-29) voided fights: S.voids [{worker, batch (none: every batch), from, to, why}]. A fight of that worker that
// ended in [from, to] is not a result: merge() drops it, and voidRun() takes it out of the worker's and this checkout's
// trials.jsonl (into voided-<tag>.jsonl next to it), so run.js, which skips what trials.jsonl already has, fights it again.
// Written by voidRun when a chunk is handed back for its host (host_gate), and by hand for a past overload (Red's void
// of mbp-boss 2026-12-28T09:00Z..2026-12-29T13:14Z, results/<b>/voided-20261229.jsonl). An exam chunk's: exam.jsonl.
const voided = (b, l) => (S.voids ?? []).some(v => (!v.batch || v.batch === b) && (l.worker ?? LEGACY_WORKER) === v.worker && l.at >= v.from && l.at <= v.to);
function purgeRemote(target, b, wn, from, to, tag, file = 'trials.jsonl') { // on target's copy: move wn's fights that ended in [from, to] to voided-<tag>.jsonl
    const def = target.name; // a line with no worker field is the file owner's (a fight run there)
    const js = `const fs=require('fs'),[f,wn,from,to,tag,def]=process.argv.slice(1);if(!fs.existsSync(f))process.exit(0);const keep=[],gone=[];` +
        `for(const x of fs.readFileSync(f,'utf8').split('\\n')){if(!x)continue;let l;try{l=JSON.parse(x)}catch{keep.push(x);continue}` +
        `((l.worker??def)===wn&&l.at>=from&&l.at<=to?gone:keep).push(x)}if(!gone.length)process.exit(0);` +
        `fs.appendFileSync(f.replace(/[^/]+\\.jsonl$/,'voided-'+tag+'.jsonl'),gone.join('\\n')+'\\n');fs.writeFileSync(f+'.tmp',keep.join('\\n')+(keep.length?'\\n':''));fs.renameSync(f+'.tmp',f);console.log(gone.length)`;
    const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
    return Number(sh(target, `cd ${wdir(target)} && ${nodeOf(target)} -e ${q(js)} ${q(`tests/arena/results/${b}/${file}`)} ${q(wn)} ${q(from)} ${q(to)} ${q(tag)} ${q(def)}`, { timeout: 120000 }) || 0);
}
function voidRun(w, b, stage, c, from, why) {
    const v = { worker: w.name, batch: b, from: new Date(from).toISOString(), to: now(), why };
    (S.voids ??= []).push(v);
    const tag = `hostgate-${v.to.slice(0, 10).replace(/-/g, '')}`;
    let remote = 0;
    const exam = stage === 'exam', file = exam ? 'exam.jsonl' : 'trials.jsonl', res = exam ? examRes(b) : localRes(b); // (an exam job's lines: exam.jsonl, on its worker only)
    { const t = w; try { remote += purgeRemote(t, b, w.name, v.from, v.to, tag, file); } catch (e) { log(`${b}: void on ${t.name} failed (${e.message.split('\n')[0]}); merge still drops those fights`); } }
    const all = readLines(res), gone = all.filter(l => voided(b, l));
    if (gone.length) { appendFileSync(path.join(path.dirname(res), `voided-${tag}.jsonl`), gone.map(l => JSON.stringify(l)).join('\n') + '\n'); writeLines(res, all.filter(l => !voided(b, l))); }
    ledger({ event: 'void', batch: b, stage, chunk: c.n, worker: w.name, from: v.from, to: v.to, fights: gone.length, remote_lines: remote, why });
    log(`${w.name}: ${b} ${stage} chunk ${c.n}: ${gone.length} fights since ${v.from} voided (${why}); the chunk goes round again`);
}
const metaFile = (b) => path.join(here, 'results', b, 'meta.json');
function batchMeta(b, extra = {}) { // results/<b>/meta.json here (the dashboard's), first taken from a worker that ran the batch
    const B = S.batches[b];
    let meta = {};
    try { meta = JSON.parse(readFileSync(metaFile(b), 'utf8')); } catch {}
    if (!meta.batch) for (const wn of B.workers ?? []) {
        const w = workerNamed(wn); if (!w) continue;
        try { const m = JSON.parse(sh(w, `cat ${resDir(w, b)}/meta.json 2>/dev/null || echo '{}'`)); if (m.batch) { meta = m; break; } } catch {}
    }
    if (!meta.batch) return;
    const full = B.stages.full && B.stages.full.chunks.some(c => c.state !== 'queued' || c.round > 0);
    const medium = B.stages.medium && B.stages.medium.chunks.some(c => c.state !== 'queued' || c.round > 0);
    // meta.stage stays screen | full (the dashboard's words); a medium shows in loop.stage / loop.medium and the plan size
    const g = groupOfBatch(B), L = listsOf(g && GR[g] ? g : null);
    const want = { ...meta, stage: meta.stage === 'full' || full ? 'full' : 'screen', loop: { group: g ?? null, parent: B.parent, status: B.status, diff: B.diff_text, stage: full ? 'full' : medium ? 'medium' : 'screen', screen: B.screen ?? null, medium: B.medium ?? null, full: B.full ?? null, ...(B.reuse ? { reuse: B.reuse } : {}) },
        plan_size: full ? L.full.length * FULL_REPEATS : (B.baseline ? (B.baseline_ids ?? L.screen).length : L.screen.length) + (medium ? L.medium.length : 0), repeats: full ? FULL_REPEATS : 1, workers: (B.workers ?? []).map(wn => `${wn}:${CFG.workers.find(x => x.name === wn)?.arenas}`).join(','),
        seed_set: full ? FULL_SEED_SET : SCREEN_SEED_SET, ...(TEST ? { kind: 'test' } : {}), ...extra };
    if (JSON.stringify(want) === JSON.stringify(meta)) return;
    writeFileSync(metaFile(b) + '.tmp', JSON.stringify(want, null, 1)); renameSync(metaFile(b) + '.tmp', metaFile(b));
}
// (groups) a batch's group: its own, or (an extra, an exam job) its owner's; null for the overall batches from before the groups
function groupOfBatch(B) { if (!B) return null; if (B.group) return B.group; if (B.xgroup) return B.xgroup; if (B.extra_of) return S.batches[B.extra_of]?.group ?? null; return null; }
const T975 = (df) => df >= 120 ? 1.98 : df >= 60 ? 2.0 : df >= 30 ? 2.04 : df >= 20 ? 2.09 : df >= 10 ? 2.23 : df >= 5 ? 2.57 : df >= 2 ? 4.3 : 12.7; // as score.js
// Seed for seed AND machine for machine: a candidate's fight counts only against the incumbent's same fight (trial,
// seed, repeat) on the same worker. Machines score differently on the same fights (2026-12-22: fighen-vm, fighen-mac
// and mbp14 0.03-0.09 under mbp-boss), so comparing across them leans against whatever ran on the slower ones.
// A batch's lines are its own plus its extras' (the same settings re-run on another worker: makeExtra).
// (groups) plus every batch in B.reuse (the same settings) and its extras
const ownSrc = (b) => [b, ...(S.batches[b]?.extras ?? [])];
// (2026-12-30) an extra with a "copy" (1, 2) fights the best's medium again on the same seeds: paired() averages the best's
// fights per trial and machine, so the medium baseline is --medium-baseline-fights a trial (candidates: one). A batch that
// reuses another's fights takes no copies.
const copyOf = (x) => S.batches[x]?.copy ?? 0;
const srcOf = (b) => [...new Set([...ownSrc(b), ...(S.batches[b]?.reuse ?? []).flatMap(r => ownSrc(r).filter(x => !copyOf(x)))])];
const linesOf = (b) => srcOf(b).flatMap(x => readLines(localRes(x)));
const linesOfCopy = (b, c) => srcOf(b).filter(x => copyOf(x) === c).flatMap(x => readLines(localRes(x)));
const copiesOf = (stage) => stage === 'medium' ? Math.max(1, Math.floor(Number(argv['medium-baseline-fights'])) || 1) : 1;
function paired(candBatch, incBatch, seeds, lines = linesOf) {
    const inc = new Map();
    for (const l of lines(incBatch)) {
        if (!seeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue;
        const k = `${lineKey(l)}|${workerOf(l)}`; if (!inc.has(k)) inc.set(k, []); inc.get(k).push(s);
    }
    const A = new Map(), Bm = new Map(); // trial_id -> [sum, n] over the matched fights
    for (const l of lines(candBatch)) {
        if (!seeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue;
        const m = inc.get(`${lineKey(l)}|${workerOf(l)}`); if (!m) continue;
        const a = A.get(l.trial_id) ?? [0, 0], bb = Bm.get(l.trial_id) ?? [0, 0];
        a[0] += s; a[1]++; bb[0] += m.reduce((x, y) => x + y, 0) / m.length; bb[1]++;
        A.set(l.trial_id, a); Bm.set(l.trial_id, bb);
    }
    const ids = [...A.keys()];
    const mA = (id) => A.get(id)[0] / A.get(id)[1], mB = (id) => Bm.get(id)[0] / Bm.get(id)[1];
    const d = ids.map(id => mA(id) - mB(id)), n = d.length;
    if (!n) return { n: 0, mean: 0, wmean: 0, ci: [0, 0], cand: null, inc: null };
    const mean = d.reduce((x, y) => x + y, 0) / n;
    const sd = n > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - mean) ** 2, 0) / (n - 1)) : 0, half = T975(n - 1) * sd / Math.sqrt(n);
    let sw = 0, swd = 0, sa = 0, sb = 0; ids.forEach((id, i) => { const w = weight(id); sw += w; swd += w * d[i]; sa += w * mA(id); sb += w * mB(id); });
    const worse = ids.map((id, i) => ({ id, d: +d[i].toFixed(3) })).filter(x => x.d < 0).sort((a, b) => a.d - b.d).slice(0, 10);
    return { n, mean: +mean.toFixed(4), ci: [+(mean - half).toFixed(4), +(mean + half).toFixed(4)], wmean: +(swd / sw).toFixed(4), cand: +(sa / sw).toFixed(4), inc: +(sb / sw).toFixed(4), worse };
}
// ---------------- extras: the same settings re-run on one worker, so comparisons can match machines ----------------
// Fulls run only on the "fulls" workers (workers.json; fighen-vm, until 2026-12-29 mbp-boss), so every full pairs with the reference's and the
// incumbent's fights on that same machine; a full that ran partly elsewhere (before 2026-12-22) gets those trials again
// there. The incumbent's screen is run on every worker, so a candidate's screen fight on any machine has its match.
const FULL_W = CFG.workers.filter(w => w.fulls && !w.disabled).map(w => w.name);
const fullOK = (w) => !FULL_W.length || FULL_W.includes(w.name);
if (!FULL_W.length && !TEST && !argv.plan) throw new Error('no enabled worker with "fulls" in workers.json: fulls would spread over machines that do not compare');
// a re-run of the group's best's full is queued or running: it brings the best's fights on the fulls worker, so no extras for them
const rerunning = (g) => inFlight(['full-queued', 'full-running'], g).some(x => x.retest_best);
function makeExtra(owner, stage, wn, ids, g = null, retry = false, copy = 0) {
    const O = S.batches[owner]; O.extras ??= [];
    const xid = `${owner}-x${O.extras.length + 1}`;
    writeBatch(xid, O.settings, owner, `extra: ${owner}'s settings, its ${stage} fights${g ? ` for group ${g}` : ''} on ${wn} (machine-matched comparisons)`, { how: 'extra', extra_of: owner, only: wn, ...(g ? { group: g } : {}) });
    S.batches[xid] = { id: xid, extra_of: owner, only: wn, xstage: stage, ...(g ? { xgroup: g } : {}), parent: owner, settings: O.settings, diff: [], diff_text: `extra: ${owner} ${stage}${g ? ` (${g})` : ''} on ${wn}`,
        how: 'extra', status: 'extra-running', created: now(), ...(retry ? { retry: true } : {}), ...(copy ? { copy } : {}), stages: { [stage]: { chunks: chunksOf(ids, argv[`${stage}-chunk`]) } } };
    O.extras.push(xid);
    ledger({ event: 'extra', batch: xid, of: owner, group: g, stage, worker: wn, trials: ids.length, ...(copy ? { copy } : {}), ...(retry ? { retry: true } : {}) });
    log(`${xid}: ${owner}'s ${stage}${g ? ` for ${g}` : ''} on ${wn} (${ids.length} trials${retry ? ', fought before but invalid: again' : ''})`);
}
// true when the owner has every expected fight of the stage (group g's trials; null: the overall lists) on each of the
// workers; else starts extras (at most 2 per stage, group and worker). An owner may serve several groups (the shared
// first incumbent loop-0000 / reference): its extras carry the group they were made for (xgroup). A running extra of
// the owner for the same stage and worker (any group, or one from before the groups) is waited for first, so the
// same trials are not queued twice.
// (2026-12-26) screen and medium: a fight of the owner's that came out invalid (or agent_left: no score) counts as
// missing too, so the candidates' fights it would pair with are not lost (quick tests failed on n < 40 when the
// reference's matching fights were invalid); those retries are extras of their own (retry: true), at most 2 more.
const RETRY_STAGES = new Set(['screen', 'medium']);
const scored = (l) => l.outcome !== 'invalid' && l.outcome !== 'agent_left';
function covered(owner, stage, workers, g = null) {
    const O = S.batches[owner]; if (!O?.settings) return true;
    O.gaveup ??= {};
    let ok = true; const exp = expectedKeys(stage, g);
    const idOf = (k) => k.split('|').slice(0, 5).join('|');
    for (let copy = 0; copy < copiesOf(stage); copy++) for (const lines of [linesOfCopy(owner, copy)]) for (const wn of new Set(workers.map(classOf))) {
        const gk = `${stage}|${g ? `${g}|` : ''}${wn}${copy ? `|copy${copy}` : ''}`;
        const any = (O.extras ?? []).map(x => S.batches[x]).filter(x => x && x.only === wn && x.xstage === stage && (x.copy ?? 0) === copy);
        const pending = new Set(any.filter(x => x.status === 'extra-running').flatMap(x => x.stages[stage].chunks.filter(c => c.state !== 'done' || !c.merged).flatMap(c => c.ids)));
        const mine = any.filter(x => (x.xgroup ?? null) === g);
        const onW = lines.filter(l => workerOf(l) === wn);
        const fought = new Set(onW.map(lineKey)), have = RETRY_STAGES.has(stage) ? new Set(onW.filter(scored).map(lineKey)) : fought;
        const gaps = new Set(exp.filter(k => !fought.has(k)).map(idOf)); // never fought there (the extras' first job)
        const miss0 = [...new Set(exp.filter(k => !have.has(k)).map(idOf))];
        let miss = miss0.filter(id => !pending.has(id)); // what a running extra will bring is not queued again
        if (miss0.length > miss.length) ok = false;
        if (O.gaveup[gk]) miss = miss.filter(id => !gaps.has(id)); // gaps given up on before: compared without them
        if (!miss.length) continue;
        const retry = !miss.some(id => gaps.has(id)), key = retry ? `${gk}|retry` : gk;
        if (O.gaveup[key]) continue;
        if (mine.some(x => x.status === 'extra-running')) { ok = false; continue; } // this group's own: the rest after it
        if (mine.filter(x => x.status !== 'extra-failed' && !!x.retry === retry).length >= 2) { O.gaveup[key] = true; log(`${owner}: ${miss.length} ${stage} trials${g ? ` of ${g}` : ''} still ${retry ? 'invalid' : 'missing'} on ${wn} after 2 ${retry ? 'retries' : 'extras'}: compared without them`); continue; }
        makeExtra(owner, stage, wn, miss, g, retry, copy); ok = false;
    }
    return ok;
}
// (2026-12-28) an extra pinned to a worker that is gone (removed / disabled in workers.json) or unreachable for
// --extra-timeout-min (30) never runs, and screens / mediums of its group waited on it forever (16 baseline extras on
// mbp14 and dell-server held archers, archers-bow, melee-heavy and flyers). Such an extra is marked extra-failed (it no
// longer counts as pending nor towards the 2 extras per worker), and covered() skips those workers until they are back.
// (2026-12-29) "down" = unusable: unreachable OR its gate closed (outside its window, on battery, in use, host over its
// limits...), since S.unusable[name] (kept across restarts; cleared only when its gate is open). Counting only unreachable
// let mbp14 (on battery / outside its window, reachable now and then) reset the clock at each contact: its 6 baseline
// extras were failed and made again about every hour (2026-12-29 07:22-12:34Z). --extra-timeout-min is now 60.
const downFor = (wn) => { const w = live.find(x => x.name === wn), t = S.unusable?.[wn]; return !w ? Infinity : t ? Date.now() - t : 0; };
const stranded = (wn) => downFor(wn) >= (argv['extra-timeout-min'] ?? 60) * 60000;
// an extra may run on any worker that scores like the one it names; a full's only on that one
const takesExtra = (X, wn) => X.xstage === 'full' ? X.only === wn : classOf(X.only) === classOf(wn);
const strandedX = (X) => { const ws = live.filter(w => takesExtra(X, w.name)); return ws.length ? ws.every(w => stranded(w.name)) : stranded(X.only); };
function failStranded() {
    for (const X of Object.values(S.batches)) {
        if (!X.extra_of || X.exam_of || X.status !== 'extra-running' || !strandedX(X)) continue;
        X.status = 'extra-failed'; X.failed = { at: now(), why: `${X.only} ${downFor(X.only) === Infinity ? 'not a worker of this run' : `unusable for ${Math.round(downFor(X.only) / 60000)} min (${S.unusable_why?.[X.only] ?? 'gate closed'})`}` };
        ledger({ event: 'extra-failed', batch: X.id, of: X.extra_of, worker: X.only, why: X.failed.why }); log(`${X.id}: failed (${X.failed.why}); ${X.extra_of}'s fights there are compared without it`);
    }
}
// the group's incumbent; its medium is its screen batch's (loop-0000 for the reference; a new incumbent's own batch),
// unless a re-run of its medium baseline set medium_batch (retest_baseline, 2026-12-28)
const incG = (g) => S.groups[g].incumbent;
const incOf = (stage, g) => stage === 'full' ? incG(g).full_batch : stage === 'medium' ? incG(g).medium_batch ?? incG(g).screen_batch : incG(g).screen_batch;
const incPending = (stage, workers, g) => (S.batches[incOf(stage, g)]?.extras ?? []).some(x => S.batches[x]?.status === 'extra-running' && (S.batches[x].xstage ?? stage) === stage && (!S.batches[x].xgroup || S.batches[x].xgroup === g) && (!workers || workers.some(wn => classOf(wn) === classOf(S.batches[x].only))));
function scoreJs(b, vs) { // score.js's own view, for the ledger (it reads every line of the batch: screen + full)
    const r = spawnSync(process.execPath, [path.join(here, 'score.js'), '--batch', b, '--vs', vs, '--json'], { encoding: 'utf8', timeout: 120000 });
    try { const j = JSON.parse(r.stdout); return { score: j.score, vs_score: j.vs_score, paired: j.paired, mean_diff: j.mean_diff, ci95: j.ci95 }; } catch { return null; }
}

// ---------------- the held-out exam (lab manager only; LAB.md) ----------------
// When a batch becomes the incumbent (and once for the incumbent the loop starts with), the new incumbent and the one
// before it (when it lacks exam fights) run the exam: the whole suite x suite.json exam.repeats on the exam seed set,
// on the fulls worker only, as exam jobs: batch "<prefix>-exam-<owner>-<k>" with the owner's settings, its
// own chunks (bulk.js --exam), handed out like extras (--exam-order interleave, the default: every other chunk on that
// worker while exams wait; first: right after the worker's own extras; after-fulls: once no full chunk waits, which
// with the groups never happens). Pinned to one machine because the exam pair (new best vs the best before) is
// compared machine for machine (paired()). Their lines go to results/<job>/exam.jsonl, never trials.jsonl: nothing that
// judges a batch (paired() over trials.jsonl, evaluate) reads them. Both done -> {event: 'exam-done', batch, vs, n,
// mean, ci, wmean} in events.jsonl + the ledger (machine-matched paired, as paired(); vs null: the batch's own scores,
// absolute: true). lab.js shows it only in health (the lab manager's), never to the Tester.
const EXAM_W = () => FULL_W[0] ?? PRIMARY?.name;
// (groups) the exam of a group: the group's trials on the exam seeds; a pair names its group (p.group; none: the overall
// pair from before the groups). Exam lines are shared like every fight: any exam job of the owner (any group, or the
// overall one) counts for every group its trials fall in.
const examJobs = (owner) => Object.values(S.batches).filter(x => x.exam_of === owner);
const examSrc = (owner) => [...new Set([owner, ...(S.batches[owner]?.reuse ?? [])])];
const examLinesOf = (owner) => [...new Set(examSrc(owner).flatMap(o => [o, ...examJobs(o).map(x => x.id)]))].flatMap(x => readLines(examRes(x)));
// (2026-12-29) only fights on today's exam worker count: a pair is compared on one machine, so a best whose exam ran on
// mbp-boss runs it again on the new one when the next best is examined against it
const examMissing = (owner, g) => { const seeds = seedsOf('exam', g), wn = EXAM_W(); const have = new Set(examLinesOf(owner).filter(l => seeds.has(l.seed) && workerOf(l) === wn).map(lineKey)); return [...new Set(expectedKeys('exam', g).filter(k => !have.has(k)).map(k => k.split('|').slice(0, 5).join('|')))]; };
function queueExam(owner, g = null) {
    const jobs = examJobs(owner);
    if (examSrc(owner).some(o => examJobs(o).some(x => x.status === 'exam-running'))) return; // wait for it: its trials may be these
    const miss = examMissing(owner, g);
    if (miss.length <= idsOf('exam', g).length * 0.2) return; // it has its exam (80% or more)
    if (jobs.filter(x => (x.xgroup ?? null) === g && x.only === EXAM_W()).length >= 2) { log(`${owner}: exam${g ? ` (${g})` : ''} still ${miss.length} trials short after 2 jobs: reported with what it has`); return; }
    const settings = S.batches[owner]?.settings ?? Object.values(S.groups ?? {}).map(G => G.incumbent).find(i => i.id === owner)?.settings ?? (owner === REF ? refDoc.settings : null);
    const wn = EXAM_W();
    if (!settings || !wn) { log(`${owner}: no exam (${!settings ? 'no settings' : 'no fulls worker'})`); return; }
    const xid = `${PREFIX}-exam-${owner}-${jobs.length + 1}`;
    writeBatch(xid, settings, owner, `exam: ${owner}'s settings on the held-out exam seeds (${EXAM_SEED_SET})${g ? `, group ${g}` : ''} on ${wn}; never used to keep or revert`, { how: 'exam', exam_of: owner, only: wn, ...(g ? { group: g } : {}) });
    S.batches[xid] = { id: xid, exam_of: owner, extra_of: owner, only: wn, xstage: 'exam', ...(g ? { xgroup: g } : {}), parent: owner, settings, diff: [], diff_text: `exam: ${owner}${g ? ` (${g})` : ''} on ${wn}`,
        how: 'exam', status: 'exam-running', created: now(), stages: { exam: { chunks: chunksOf(miss, argv['exam-chunk']) } } };
    ledger({ event: 'exam-queued', batch: xid, of: owner, group: g, worker: wn, trials: miss.length });
    log(`${xid}: ${owner}'s exam${g ? ` (${g})` : ''} on ${wn} (${miss.length} trials x ${EXAM_REPEATS})`);
}
function examPair(batch, vs, g = null) {
    S.exam ??= { pairs: [] };
    S.exam.pairs.push({ batch, vs: vs ?? null, ...(g ? { group: g } : {}), queued: now() });
    ledger({ event: 'exam-pair', batch, vs: vs ?? null, group: g });
    queueExam(batch, g); if (vs) queueExam(vs, g);
}
function examsDone() {
    for (const p of S.exam?.pairs ?? []) {
        if (p.done) continue;
        const g = p.group ?? null;
        if (g && !GR[g]) continue; // a group this run does not climb (--groups)
        const examSeeds = seedsOf('exam', g);
        const owners = [p.batch, p.vs].filter(Boolean);
        if (owners.some(o => examSrc(o).some(x => examJobs(x).some(j => j.status === 'exam-running')))) continue;
        if (owners.some(o => examMissing(o, g).length > idsOf('exam', g).length * 0.2 && examJobs(o).filter(x => (x.xgroup ?? null) === g && x.only === EXAM_W()).length < 2)) { owners.forEach(o => queueExam(o, g)); continue; } // short: another job (twice at most)
        let r;
        if (p.vs) { const x = paired(p.batch, p.vs, examSeeds, examLinesOf); r = { n: x.n, mean: x.mean, ci: x.ci, wmean: x.wmean, score: x.cand, vs_score: x.inc }; }
        else { // no earlier incumbent: the batch's own exam scores (per trial mean; weighted as everywhere)
            const per = new Map(); for (const l of examLinesOf(p.batch)) { if (!examSeeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue; const a = per.get(l.trial_id) ?? [0, 0]; a[0] += s; a[1]++; per.set(l.trial_id, a); }
            const ids = [...per.keys()], v = ids.map(id => per.get(id)[0] / per.get(id)[1]), n = v.length;
            const mean = n ? v.reduce((a, b) => a + b, 0) / n : 0, sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0, half = n ? T975(n - 1) * sd / Math.sqrt(n) : 0;
            let sw = 0, sws = 0; ids.forEach((id, i) => { const w = weight(id); sw += w; sws += w * v[i]; });
            r = { n, mean: +mean.toFixed(4), ci: [+(mean - half).toFixed(4), +(mean + half).toFixed(4)], wmean: sw ? +(sws / sw).toFixed(4) : 0, absolute: true };
        }
        p.done = now(); p.result = r;
        ledger({ event: 'exam-done', group: g, batch: p.batch, vs: p.vs, ...r }); event({ event: 'exam-done', group: g, batch: p.batch, vs: p.vs, ...r });
        log(`exam${g ? ` [${g}]` : ''} ${p.batch}${p.vs ? ` vs ${p.vs}` : ''}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n})${r.absolute ? ' (its own scores)' : ''}`);
    }
}
// an exam job's lines: pulled from its worker's exam.jsonl, stamped with the worker, kept in results/<job>/exam.jsonl
function mergeExam(b) {
    const B = S.batches[b], w = workerNamed(B.only);
    const union = new Map(readLines(examRes(b)).map(l => [lineId(l), l]));
    const local = path.join(STATE_DIR, 'pull', B.only, `${b}.exam.jsonl`);
    if (w && rsyncFrom(w, `${resDir(w, b)}/exam.jsonl`, local)) for (const l of readLines(local)) if (!union.has(lineId(l))) union.set(lineId(l), { ...l, worker: l.worker ?? B.only });
    const all = [...union.values()].filter(l => !voided(b, l)); // (2026-12-29) voided fights stay out
    mkdirSync(path.dirname(examRes(b)), { recursive: true });
    writeLines(examRes(b), all);
    S.counts ??= {}; S.counts[b] = all.filter(l => LEG.seeds.exam.has(l.seed) || Object.values(GR).some(L => L.seeds.exam.has(l.seed))).length; // progress (the stall check)
}

// stage bookkeeping: every chunk done -> missing fights go round again (twice at most) -> evaluate
function expectedKeys(stage, g = null) {
    const ids = idsOf(stage, g);
    if (stage === 'screen') return ids.map(id => `${id}|${seedOf(SCREEN_SEED_SET, id, 0)}|0`);
    if (stage === 'medium') return ids.map(id => `${id}|${seedOf(MEDIUM_SEED_SET, id, 0)}|0`);
    if (stage === 'exam') return ids.flatMap(id => [...Array(EXAM_REPEATS).keys()].map(r => `${id}|${seedOf(EXAM_SEED_SET, id, r)}|${r}`));
    return ids.flatMap(id => [...Array(FULL_REPEATS).keys()].map(r => `${id}|${seedOf(FULL_SEED_SET, id, r)}|${r}`));
}
// the keys a batch's stage must have: a group batch its group's lists; the baseline its own list (every group's
// screen); an exam job the trials of its chunks
function expectedOf(B, stage) {
    if (B.baseline && stage === 'screen' && B.baseline_ids) return B.baseline_ids.map(id => `${id}|${seedOf(SCREEN_SEED_SET, id, 0)}|0`);
    if (B.exam_of) { const ids = new Set(B.stages.exam.chunks.flatMap(c => c.ids)); return [...ids].flatMap(id => [...Array(EXAM_REPEATS).keys()].map(r => `${id}|${seedOf(EXAM_SEED_SET, id, r)}|${r}`)); }
    return expectedKeys(stage, B.group ?? null);
}
// the exam's lines live in exam.jsonl, never in trials.jsonl (nothing that judges a batch reads them)
const examRes = (b) => path.join(here, 'results', b, 'exam.jsonl');
function stageComplete(b, stage) {
    const B = S.batches[b], st = B.stages[stage];
    if (st.chunks.some(c => c.state !== 'done')) return false;
    // (groups) its own lines, its extras' and its reused batches' (a full: on the fulls workers)
    const lines = stage === 'exam' ? readLines(examRes(b)) : linesOf(b).filter(l => stage !== 'full' || !FULL_W.length || FULL_W.includes(workerOf(l)));
    const have = new Set(lines.map(lineKey));
    const missing = expectedOf(B, stage).filter(k => !have.has(k));
    if (missing.length) {
        const missIds = new Set(missing.map(k => k.split('|').slice(0, 5).join('|')));
        const again = st.chunks.filter(c => c.ids.some(id => missIds.has(id)) && c.round < 2);
        if (again.length) { for (const c of again) { c.state = 'queued'; c.round++; } log(`${b} ${stage}: ${missing.length} fights missing, ${again.length} chunks again`); return false; }
    }
    st.missing = missing.length;
    if (stage === 'full' && FULL_W.length && (FULL_W.some(stranded) || !covered(b, 'full', FULL_W, B.group ?? null))) return false; // its fights on the fulls machines (down for long: wait for it)
    return true;
}
function evaluate(b, stage) {
    const B = S.batches[b], g = B.group ?? null;
    if (!B.baseline && !g) { log(`${b}: no group (a batch from before the groups): not judged`); B.status = 'cancelled'; return; }
    const inc = g ? incG(g) : null, seeds = B.baseline ? new Set(expectedOf(B, 'screen').map(k => k.split('|')[5])) : seedsOf(stage, g), L = g ? GR[g] : null;
    const have = linesOf(b).filter(l => seeds.has(l.seed) && (stage !== 'full' || !FULL_W.length || FULL_W.includes(workerOf(l)))).length;
    const expected = expectedOf(B, stage).length;
    if (have < expected * 0.5) { B.status = 'error'; S.bad_stages = (S.bad_stages ?? 0) + 1; ledger({ event: `${stage}-failed`, batch: b, group: g, fights: have, expected }); log(`${b} ${stage}: only ${have}/${expected} fights: error`); return; }
    S.bad_stages = 0;
    const tag = g ? ` [${g}]` : '';
    if (stage === 'screen') {
        if (B.baseline) { B.status = 'baseline'; B.screen = paired(b, b, seeds); ledger({ event: 'baseline-screen', batch: b, fights: have, score: B.screen.cand }); log(`${b}: baseline screen done (${have} fights, weighted ${B.screen.cand})`); return; }
        const r = paired(b, inc.screen_batch, seeds);
        B.screen = { ...r, vs: inc.screen_batch, fights: have };
        const pass = r.n >= L.screen.length * 0.8 && r.wmean > argv['screen-margin'];
        B.screen.pass = pass;
        const G = S.groups[g]; G.opt.sigma = Math.min(0.3, Math.max(0.03, G.opt.sigma * (pass ? 1.15 : 0.97)));
        B.status = pass ? 'waiting' : 'rejected';
        ledger({ event: 'screen', batch: b, group: g, parent: B.parent, vs: inc.screen_batch, diff: B.diff, ...r, pass });
        log(`${b}${tag} screen vs ${inc.screen_batch}: weighted ${r.wmean >= 0 ? '+' : ''}${r.wmean} (${r.cand} vs ${r.inc}, n ${r.n}) -> ${pass ? 'PASS: waits for a medium' : 'rejected'}`);
    } else if (stage === 'medium') {
        const vs = incOf('medium', g), r = paired(b, vs, seeds);
        const m = argv['medium-margin'];
        const pass = r.n >= L.medium.length * 0.8 && r.mean > m && r.wmean > m && r.ci[0] > argv['medium-ci-floor'];
        B.medium = { ...r, vs, fights: have, pass };
        B.status = pass ? 'waiting-full' : 'medium-rejected';
        ledger({ event: 'medium', batch: b, group: g, parent: B.parent, vs, diff: B.diff, ...r, pass });
        event({ event: 'medium-done', group: g, batch: b, vs, n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, pass, by: B.how, slate: B.slate ?? null });
        log(`${b}${tag} medium vs ${vs}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n}) -> ${pass ? 'PASS: waits for a full' : 'rejected'}`);
    } else if (B.retest_best) {
        // (2026-12-26) a re-run of the group's best's full: its fights become the best's full (what every later full
        // is judged against); the old full stays on disk. B.rerun: the new fights vs the old ones (drift), never B.full.
        const r = paired(b, inc.full_batch, seeds), applies = inc.id === B.retest_best;
        B.full_done = now(); B.rerun = { ...r, vs: inc.full_batch, fights: have, applied: applies };
        if (applies) {
            const old = inc.full_batch;
            inc.full_batch = b; inc.full_was = [...(inc.full_was ?? []), old];
            if (S.batches[inc.id]) S.batches[inc.id].best_full = b; // a revert to it later uses this full
            B.status = 'best-full';
            for (const x of Object.values(S.batches)) if (x.status === 'best-full' && x.id !== b && x.group === g) x.status = 'best-full-old';
        } else B.status = 'rerun-unused';
        if (!r.n) B.rerun.note = `no fight in common on one machine with ${B.rerun.vs} (the fulls moved): no drift measured, the means are not a result`;
        ledger({ event: 'best-full-rerun', batch: b, group: g, of: B.retest_best, replaced: B.rerun.vs, applied: applies, ...r, ...(r.n ? {} : { note: B.rerun.note }) });
        event({ event: 'best-full-rerun', group: g, batch: b, of: B.retest_best, vs: B.rerun.vs, n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, applied: applies, slate: B.slate ?? null, ...(r.n ? {} : { note: B.rerun.note }) });
        log(`${b}${tag} re-run of ${B.retest_best}'s full vs ${B.rerun.vs}: ${r.n ? `mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n})` : B.rerun.note} -> ${applies ? `now ${g}'s best's full` : `not used (the best is now ${inc.id})`}`);
    } else {
        const r = paired(b, inc.full_batch, seeds);
        const better = r.n >= L.full.length * 0.8 && r.ci[0] > 0 && r.wmean > 0;
        B.full_done = now();
        B.full = { ...r, vs: inc.full_batch, fights: have, score_js: B.reuse?.length ? null : scoreJs(b, inc.full_batch) }; // (score.js reads only the batch's own file)
        ledger({ event: 'full', batch: b, group: g, parent: B.parent, vs: inc.full_batch, diff: B.diff, ...r, score_js: B.full.score_js, better });
        event({ event: 'full-done', group: g, batch: b, vs: inc.full_batch, n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, better, by: B.how, slate: B.slate ?? null });
        log(`${b}${tag} full vs ${inc.full_batch}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n}) -> ${better ? 'NEW INCUMBENT' : 'not better'}`);
        if (better) {
            ledger({ event: 'incumbent', group: g, batch: b, was: inc.id }); event({ event: 'incumbent', group: g, batch: b, was: inc.id });
            S.groups[g].incumbent = { id: b, screen_batch: b, full_batch: b, settings: B.settings, since: now(), was: inc.id };
            B.status = 'incumbent';
            for (const x of Object.values(S.batches)) if (x.status === 'incumbent' && x.id !== b && x.group === g) x.status = 'was-incumbent';
            examPair(b, inc.id, g); // the lab manager's held-out check of the group's new best and the one before it
        } else B.status = 'not-better';
    }
    try { batchMeta(b); } catch (e) { log(`meta ${b}: ${e.message}`); }
}

// ---------------- scheduling ----------------
// g given: only that group's batches
const inFlight = (st, g) => Object.values(S.batches).filter(b => st.includes(b.status) && (g === undefined || b.group === g));
const toMedium = (B) => { startStage(B, 'medium', 'medium-queued'); };
const toFull = (B) => { startStage(B, 'full', 'full-queued'); };
// (groups) the fair share between the groups: weighted round-robin (stride). A group's weight is what its incumbent
// loses per trial, 1 - its mean full-run score over the group's trials (--group-weights even: all 1); its share is the
// fights handed out to it (S.groups[g].served) over its weight; the free worker goes to the group with the smallest
// share among those with work for it. A group with nothing queued banks no credit (liftIdle).
const lossCache = new Map();
function groupLoss(g) {
    const inc = incG(g), k = `${inc.full_batch}|${S.counts?.[inc.full_batch] ?? 0}`;
    const c = lossCache.get(g); if (c && c.k === k) return c.v;
    const seeds = seedsOf('full', g), per = new Map();
    for (const l of linesOf(inc.full_batch)) { if (!seeds.has(l.seed)) continue; const s = trialScore(l, NS); if (s === null) continue; const a = per.get(l.trial_id) ?? [0, 0]; a[0] += s; a[1]++; per.set(l.trial_id, a); }
    const v = per.size ? 1 - [...per.values()].reduce((x, a) => x + a[0] / a[1], 0) / per.size : 0.5;
    lossCache.set(g, { k, v, n: per.size }); return v;
}
const groupWeight = (g) => argv['group-weights'] === 'even' ? 1 : Math.max(0.05, groupLoss(g));
const share = (g) => (S.groups[g].served ?? 0) / groupWeight(g);
const pickGroup = (gs) => [...gs].sort((a, b) => share(a) - share(b) || groupWeight(b) - groupWeight(a) || (a < b ? -1 : 1))[0];
function liftIdle() {
    const queued = (g) => inFlight(['screen-queued', 'screening', 'medium-queued', 'medium-running', 'full-queued', 'full-running'], g).some(B => Object.values(B.stages).some(st => st.chunks.some(c => c.state !== 'done')));
    const active = GROUP_NAMES.filter(queued); if (!active.length) return;
    const floor = Math.min(...active.map(share));
    for (const g of GROUP_NAMES) if (!active.includes(g)) S.groups[g].served = Math.max(S.groups[g].served ?? 0, Math.round(floor * groupWeight(g)));
}
function topUp(openScreeners) {
    for (const g of GROUP_NAMES) {
        const L = GR[g];
        // promote the group's best medium-passers to the full stage, at most --max-fulls queued or running at once (per group)
        const fulls = inFlight(['full-queued', 'full-running'], g).filter(B => !B.retest_best).length; // (a best's re-run: not a candidate's slot)
        const rank = (B) => B.medium?.wmean ?? B.screen?.wmean ?? B.rank ?? -9;
        const waitingFull = inFlight(['waiting-full'], g).filter(B => !heldFull(B)).sort((a, b) => rank(b) - rank(a));
        for (const B of waitingFull.slice(0, Math.max(0, argv['max-fulls'] - fulls))) {
            toFull(B);
            ledger({ event: 'full-queued', batch: B.id, group: g, screen_wmean: B.screen?.wmean ?? null, medium_wmean: B.medium?.wmean ?? null, reused: B.stages.full.reused ?? 0 }); log(`${B.id} [${g}]: to the full stage (medium weighted ${B.medium ? `${B.medium.wmean >= 0 ? '+' : ''}${B.medium.wmean}` : '-'}${B.stages.full.reused ? `; ${B.stages.full.reused} trials already fought` : ''})`);
        }
        // promote the group's best screen-passers to the medium stage, at most --max-mediums queued or running at once (per group)
        const mediums = inFlight(['medium-queued', 'medium-running'], g).length;
        const waiting = inFlight(['waiting'], g).sort((a, b) => b.screen.wmean - a.screen.wmean);
        if (!L.medium.length) for (const B of waiting) { B.status = 'waiting-full'; log(`${B.id} [${g}]: no medium list: waits for a full`); }
        else for (const B of waiting.slice(0, Math.max(0, argv['max-mediums'] - mediums))) {
            toMedium(B);
            ledger({ event: 'medium-queued', batch: B.id, group: g, screen_wmean: B.screen.wmean }); log(`${B.id} [${g}]: to the medium stage (screen +${B.screen.wmean})`);
        }
    }
    // filler: new candidates around a group's incumbent, enough to keep every free screen worker busy (all groups
    // together); not in a group whose passers pile up; the group by the fair share, a group with no screen queued first
    const testDone = (g) => TEST && (S.groups[g].made ?? 0) >= (argv.candidates ?? 1);
    const open = GROUP_NAMES.filter(g => inFlight(['waiting', 'waiting-full'], g).filter(B => !heldFull(B)).length < argv['max-waiting'] && !testDone(g));
    const want = TEST ? Infinity : Math.max(1, openScreeners);
    for (let guard = 0; guard < 50; guard++) {
        const cand = open.filter(g => !testDone(g));
        if (!cand.length || inFlight(['screen-queued', 'screening']).filter(b => !b.baseline).length >= want) break;
        const idle = cand.filter(g => !inFlight(['screen-queued', 'screening'], g).length);
        if (TEST && !idle.length) break;
        const g = pickGroup(idle.length ? idle : cand), G = S.groups[g];
        const { settings, how } = propose(incG(g).settings, G);
        newBatch(nextId(), settings, incG(g).id, how, { filler: true, group: g });
    }
}
function nextChunk(w) {
    const extras = [], exams = [], per = {}, reruns = []; let baseline = null;
    for (const B of Object.values(S.batches)) {
        if (B.exam_of) { if (B.status === 'exam-running' && B.only === w.name) for (const c of B.stages.exam.chunks) if (c.state === 'queued') exams.push([B.id, 'exam', c]); continue; }
        if (B.extra_of) { if (B.status === 'extra-running' && takesExtra(B, w.name)) for (const [stage, st] of Object.entries(B.stages)) for (const c of st.chunks) if (c.state === 'queued') extras.push([B.id, stage, c]); continue; }
        if (B.baseline) { if (['screen-queued', 'screening'].includes(B.status)) for (const c of B.stages.screen.chunks) if (c.state === 'queued') baseline ??= [B.id, 'screen', c]; continue; }
        const g = B.group; if (!g || !GR[g]) continue;
        if (B.retest_best) { if (['full-queued', 'full-running'].includes(B.status)) for (const c of B.stages.full.chunks) if (c.state === 'queued') reruns.push([B.id, 'full', c]); continue; }
        const q = per[g] ??= { screens: [], mediums: [], fulls: [] };
        if (['screen-queued', 'screening'].includes(B.status)) for (const c of B.stages.screen.chunks) if (c.state === 'queued') q.screens.push([B.id, 'screen', c]);
        if (['medium-queued', 'medium-running'].includes(B.status)) for (const c of B.stages.medium.chunks) if (c.state === 'queued') q.mediums.push([B.id, 'medium', c]);
        if (['full-queued', 'full-running'].includes(B.status)) for (const c of B.stages.full.chunks) if (c.state === 'queued') q.fulls.push([B.id, 'full', c]);
    }
    if (extras.length) return extras[0]; // a worker's own extras first: comparisons wait on them
    if (exams.length && argv['exam-order'] === 'first') return exams[0]; // (extras-like; only on its own worker)
    if (baseline) return baseline;
    // interleave: the worker's last chunk was not an exam -> an exam now (exam, other, exam, other ... while exams wait)
    if (exams.length && argv['exam-order'] === 'interleave' && !S.exam_turn?.[w.name]) return exams[0]; // the first incumbent's screen before anything is judged against it
    const canFull = fullOK(w);
    // within the picked group: the fulls worker fulls, then mediums, then screens; the others mediums (worth more than a new screen), screens
    const order = w.prefer === 'full' ? ['fulls', 'mediums', 'screens'] : ['mediums', 'screens', 'fulls'];
    const usable = (k) => k !== 'fulls' || canFull;
    // (2026-12-26) a re-run of a group's best's full goes ahead of every other full (the group's fulls wait to be judged against it)
    if (canFull && reruns.length) return reruns[0];
    // the exams (after-fulls) on the fulls worker: once no group has a full chunk waiting
    if (exams.length && argv['exam-order'] === 'after-fulls' && !(canFull && Object.values(per).some(q => q.fulls.length))) return exams[0];
    // (2026-12-29) a group's fulls: the one under way first, then the best medium (was: the lowest id)
    const fr = ([b]) => { const B = S.batches[b]; return (B.status === 'full-running' ? 100 : 0) + (B.medium?.wmean ?? B.screen?.wmean ?? -9); };
    for (const q of Object.values(per)) q.fulls.sort((a, b) => fr(b) - fr(a));
    let gs = Object.keys(per).filter(g => order.some(k => usable(k) && per[g][k].length));
    if (canFull && w.prefer === 'full' && fullsFirst()) { const f = gs.filter(g => per[g].fulls.length); if (f.length) gs = f; }
    if (!gs.length) return exams[0] ?? null;
    const g = pickGroup(gs);
    for (const k of order) if (usable(k) && per[g][k].length) return per[g][k][0];
    return null;
}


// ---------------- lab (LAB.md): the Tester's slates, slate/full events, new code between chunks ----------------
// A slate: results/loop/slates/pending/<id>.json, written by lab.js start-test (validated there and again here):
// {group, note, setups: [{changes: {"a.b.c": value}, base: "incumbent" | batch id, why, retest}], mediums: [batch ids], fulls: [batch ids], cancel: [ids]}
// (groups) a slate is for ONE group: its setups start from that group's incumbent (or a batch of that group) and are
// judged only there; mediums, fulls and cancels name batches of that group.
// mediums: screened setups to the medium stage (any screen result); fulls: to the full run, skipping the medium
// retest_best: true (2026-12-26): a new batch (how 'retest-best') with the incumbent's settings, reusing nothing, runs the
// group's full ahead of every other full (nextChunk); the group's candidate fulls wait to be judged until it is done; then
// it is the incumbent's full_batch (old ones in incumbent.full_was; B.rerun = new vs old; status best-full).
function takeSlates() {
    const dir = path.join(SLATES, 'pending'); if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
        const file = path.join(dir, f), id = f.replace(/\.json$/, '');
        let sl; try { sl = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { log(`slate ${id}: not JSON yet (${e.message})`); continue; }
        S.slates ??= {};
        const g = sl.group ?? null;
        if (g && !S.groups[g]) { log(`slate ${id}: group ${g} is not climbed in this run: left pending`); continue; }
        const made = [], problems = [];
        if (!g) problems.push('no group: a slate is for one group (the setups were not queued)');
        const mine = (b) => S.batches[b]?.group === g;
        for (const [i, su] of (g ? sl.setups ?? [] : []).entries()) {
            try {
                const inc = incG(g);
                const baseId = !su.base || su.base === 'incumbent' ? inc.id : su.base;
                const base = baseId === inc.id ? inc.settings : S.batches[baseId]?.settings;
                if (!base) throw new Error(`base ${baseId} unknown`);
                const st = JSON.parse(JSON.stringify(base));
                for (const [p, v] of Object.entries(su.changes ?? {})) set(st, p.split('.'), v);
                fix(st);
                const sig = JSON.stringify(st);
                if (!diffOf(base, st).length && !Object.keys(su.changes ?? {}).length) throw new Error('no change');
                const bid = nextId();
                newBatch(bid, st, baseId, 'tester', { slate: id, why: su.why ?? '', group: g, ...(su.retest ? { retest: true } : {}) });
                if (!S.groups[g].seen.includes(sig)) S.groups[g].seen.push(sig);
                made.push(bid);
            } catch (e) { problems.push(`setup ${i + 1}: ${e.message}`); }
        }
        let rerun = null;
        if (g && sl.retest_best) {
            const inc = incG(g), open = inFlight(['full-queued', 'full-running'], g).find(B => B.retest_best);
            if (open) problems.push(`retest_best: ${open.id} already re-runs ${open.retest_best}'s full`);
            else {
                rerun = nextId();
                writeBatch(rerun, inc.settings, inc.id, `loop: re-run of ${inc.id}'s full, group ${g} (${id}): its fights replace the best's full ${inc.full_batch}`, { how: 'retest-best', group: g });
                S.batches[rerun] = { id: rerun, parent: inc.id, settings: inc.settings, diff: [], diff_text: `re-run of ${inc.id}'s full`, how: 'retest-best', retest_best: inc.id, group: g, slate: id, why: sl.retest_best_why ?? sl.note ?? '', status: 'full-queued', created: now(), stages: {} };
                startStage(S.batches[rerun], 'full', 'full-queued');
                ledger({ event: 'full-queued', batch: rerun, group: g, by: 'tester', slate: id, retest_best: inc.id, replaces: inc.full_batch }); log(`${rerun} [${g}]: re-run of ${inc.id}'s full (replaces ${inc.full_batch}; tester, ${id})`);
            }
        }
        // (2026-12-28) retest_baseline: ["screen", "medium"] (lab.js: retest_best with stages) re-runs the group's best's
        // quick baselines on the current code: a new batch (how 'retest-baseline', the best's settings, reusing no fight)
        // becomes at once the incumbent's screen_batch and / or medium_batch; it has no fights, so covered() runs them as
        // extras on every worker (the screen now, the medium while a medium of the group is wanted), and screens / mediums
        // of the group wait for them on their workers (incPending) and are judged against them. The old batch: screen_was /
        // medium_was. Drift (new vs old, machine-matched) once each stage's extras are done: rebaselineDone().
        let rebase = null;
        const stages = g ? [...new Set((Array.isArray(sl.retest_baseline) ? sl.retest_baseline : []).filter(x => ['screen', 'medium'].includes(x)))] : [];
        if (g && sl.retest_baseline !== undefined && !stages.length) problems.push('retest_baseline: a list of "screen" and / or "medium"');
        if (stages.includes('medium') && !GR[g].medium.length) { problems.push('retest_baseline: the group has no medium list'); stages.splice(stages.indexOf('medium'), 1); }
        if (stages.length) {
            const inc = incG(g), was = { screen: incOf('screen', g), medium: incOf('medium', g) };
            rebase = nextId();
            writeBatch(rebase, inc.settings, inc.id, `loop: re-run of ${inc.id}'s ${stages.join(' + ')} baseline, group ${g} (${id}) on the current code: replaces ${stages.map(st => `${st} ${was[st]}`).join(', ')}`, { how: 'retest-baseline', group: g });
            S.batches[rebase] = { id: rebase, parent: inc.id, settings: inc.settings, diff: [], diff_text: `re-run of ${inc.id}'s ${stages.join(' + ')} baseline`, how: 'retest-baseline', rebaseline_of: inc.id,
                rebaseline_stages: stages, replaces: Object.fromEntries(stages.map(st => [st, was[st]])), group: g, slate: id, why: sl.retest_best_why ?? sl.note ?? '', status: 'baseline-rerun', created: now(), stages: {} };
            if (!stages.includes('medium')) inc.medium_batch = was.medium; // the medium stays on the old batch
            for (const st of stages) { inc[`${st}_batch`] = rebase; inc[`${st}_was`] = [...(inc[`${st}_was`] ?? []), was[st]]; }
            if (S.batches[inc.id]) for (const st of stages) S.batches[inc.id][`best_${st}`] = rebase; // a revert to it later uses these
            for (const x of Object.values(S.batches)) if (x.status === 'baseline-rerun' && x.group === g && incOf('screen', g) !== x.id && incOf('medium', g) !== x.id) x.status = 'baseline-rerun-old'; // an earlier re-run no longer used
            ledger({ event: 'baseline-rerun', batch: rebase, group: g, by: 'tester', slate: id, of: inc.id, stages, replaces: S.batches[rebase].replaces });
            event({ event: 'baseline-rerun', group: g, batch: rebase, of: inc.id, stages, replaces: S.batches[rebase].replaces, slate: id });
            log(`${rebase} [${g}]: re-run of ${inc.id}'s ${stages.join(' + ')} baseline (replaces ${stages.map(st => `${st} ${was[st]}`).join(', ')}; tester, ${id}); the ${stages.join(' / ')} tests of ${g} are judged against it`);
        }
        const mediums = [];
        for (const b of g ? sl.mediums ?? [] : []) {
            const B = S.batches[b];
            if (!B || !mine(b) || B.extra_of || !B.screen || B.medium || B.full || !['waiting', 'rejected', 'cancelled'].includes(B.status)) { problems.push(`medium ${b}: not a screened candidate of ${g} without a medium or full`); continue; }
            if (!GR[g].medium.length) { problems.push(`medium ${b}: no medium list`); continue; }
            toMedium(B); B.medium_by = 'tester'; mediums.push(b);
            ledger({ event: 'medium-queued', batch: b, group: g, by: 'tester', slate: id }); log(`${b} [${g}]: to the medium stage (tester, ${id})`);
        }
        const fulls = [];
        for (const b of g ? sl.fulls ?? [] : []) {
            const B = S.batches[b];
            if (!B || !mine(b) || B.extra_of || !B.screen || ['full-queued', 'full-running', 'incumbent'].includes(B.status)) { problems.push(`full ${b}: not a screened candidate of ${g}`); continue; }
            // (a medium under way stops: its chunks are not handed out any more; what ran is kept)
            toFull(B); B.full_by = 'tester'; fulls.push(b);
            ledger({ event: 'full-queued', batch: b, group: g, by: 'tester', slate: id }); log(`${b} [${g}]: to the full stage (tester, ${id})`);
        }
        for (const b of g ? sl.cancel ?? [] : []) {
            const B = S.batches[b];
            // a queued screen, a screen-passer waiting for its medium or full, a medium, or a full run (its running chunk
            // ends; what ran is kept, with the paired result so far in the ledger); its extras stop too
            if (B && mine(b) && !B.extra_of && ['screen-queued', 'screening', 'waiting', 'medium-queued', 'medium-running', 'waiting-full', 'full-queued', 'full-running'].includes(B.status)) {
                const was = B.status, partial = was === 'full-running' ? paired(b, incG(g).full_batch, seedsOf('full', g)) : was === 'medium-running' ? paired(b, incOf('medium', g), seedsOf('medium', g)) : null;
                B.status = 'cancelled'; B.cancelled = { at: now(), was, slate: id, ...(partial ? { partial: { n: partial.n, mean: partial.mean, ci: partial.ci, wmean: partial.wmean } } : {}) };
                for (const x of B.extras ?? []) if (S.batches[x]?.status === 'extra-running') S.batches[x].status = 'extra-cancelled';
                ledger({ event: 'cancelled', batch: b, group: g, slate: id, was, ...(partial ? { partial: B.cancelled.partial } : {}) });
            } else problems.push(`cancel ${b}: not a batch of ${g} that is queued, waiting, in a medium or in a full run`);
        }
        S.slates[id] = { at: now(), group: g, note: sl.note ?? '', batches: made, mediums, fulls, ...(rerun ? { retest_best: rerun } : {}), ...(rebase ? { retest_baseline: rebase } : {}), problems, done: !made.length };
        mkdirSync(path.join(SLATES, 'accepted'), { recursive: true });
        renameSync(file, path.join(SLATES, 'accepted', f));
        ledger({ event: 'slate', slate: id, group: g, batches: made, mediums, fulls, ...(rerun ? { retest_best: rerun } : {}), ...(rebase ? { retest_baseline: rebase } : {}), problems });
        event({ event: 'slate-accepted', group: g, slate: id, batches: made, mediums, fulls, ...(rerun ? { retest_best: rerun } : {}), ...(rebase ? { retest_baseline: rebase } : {}), problems });
        log(`slate ${id}${g ? ` [${g}]` : ''}: ${made.length} setups queued${problems.length ? `, ${problems.length} problems` : ''}`);
        // a slate with no setups (only cancels, mediums or fulls) wakes no one: nothing new was learned
    }
}
// (2026-12-28) a re-run of a group's best's quick baselines: once a stage's extras (the fights on each worker) are all
// done, its drift vs the batch it replaced (machine-matched, paired as a candidate would be) goes to B.drift[stage],
// the ledger and events ('baseline-rerun-done'); judging never waits for this.
function rebaselineDone(g) {
    for (const B of Object.values(S.batches)) {
        if (!B.rebaseline_of || B.group !== g) continue;
        for (const st of B.rebaseline_stages ?? []) {
            if (B.drift?.[st]) continue;
            const xs = (B.extras ?? []).map(x => S.batches[x]).filter(x => x && x.xstage === st);
            if (!xs.length || xs.some(x => x.status === 'extra-running')) continue;
            const r = paired(B.id, B.replaces[st], seedsOf(st, g));
            (B.drift ??= {})[st] = { ...r, vs: B.replaces[st], at: now(), workers: [...new Set(xs.map(x => x.only))] };
            ledger({ event: 'baseline-rerun-done', batch: B.id, group: g, stage: st, vs: B.replaces[st], ...r });
            event({ event: 'baseline-rerun-done', group: g, batch: B.id, stage: st, vs: B.replaces[st], n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, slate: B.slate ?? null });
            log(`${B.id} [${g}] re-run ${st} baseline vs ${B.replaces[st]}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n})`);
        }
    }
}
function slatesDone() {
    for (const [id, sl] of Object.entries(S.slates ?? {})) {
        if (sl.done) continue;
        const Bs = sl.batches.map(b => S.batches[b]).filter(Boolean);
        if (Bs.some(B => ['screen-queued', 'screening'].includes(B.status))) continue;
        sl.done = now();
        const results = Bs.map(B => ({ batch: B.id, status: B.status, why: B.why, diff: B.diff_text, screen: B.screen ? { wmean: B.screen.wmean, n: B.screen.n, ci: B.screen.ci } : null }));
        event({ event: 'slate-done', group: sl.group ?? null, slate: id, passed: Bs.filter(B => B.screen?.pass ?? !['rejected', 'error', 'cancelled'].includes(B.status)).length, results });
        log(`slate ${id}${sl.group ? ` [${sl.group}]` : ''} done: ${results.filter(r => r.status !== 'rejected').length}/${results.length} passed`);
    }
}
// (lab) Red's / the lab manager's requests: results/loop/requests/pending/<id>.json, written by lab.js (validated there
// and again here), taken at the next poll, moved to requests/done/ with the outcome ({..., done, result | problems}).
// revert {group, to: batch id | "reference", reason, by}: the group's incumbent goes back to an earlier one of its own
// (a batch that was its incumbent, or the reference: its screen batch, medium (= screen batch) and full batch, its
// settings), since now, was = the reverted id; ledger + event 'incumbent' with reason 'revert'; the reverted batch is
// was-incumbent and its running screen / medium / full extras stop (nothing is compared with it any more; its exam
// jobs run on). As after any incumbent change, queued screens, mediums and fulls are judged against the restored
// incumbent when they finish (evaluate reads the incumbent then). Candidates already judged against the reverted one
// are judged again on the fights they have (re-run only what the restored incumbent's comparison lacks): a screen-passer
// waiting for its medium, and a screen rejected in a slate not yet done, go back to 'screening'; one waiting for its full
// whose medium was against the reverted one goes back to 'medium-running'. Their earlier result stays in B.rejudged.
const REQUESTS = path.join(STATE_DIR, 'requests');
function takeRequests() {
    const dir = path.join(REQUESTS, 'pending'); if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
        const file = path.join(dir, f), id = f.replace(/\.json$/, '');
        let rq; try { rq = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { log(`request ${id}: not JSON yet (${e.message})`); continue; }
        const g = rq.group, problems = [];
        if (rq.kind !== 'revert') problems.push(`unknown request kind ${rq.kind}`);
        else if (!S.groups[g]) { if (GROUPS.groups.some(x => x.group === g)) { log(`request ${id}: group ${g} is not climbed in this run: left pending`); continue; } problems.push(`no group ${g}`); }
        const old = S.groups[g]?.incumbent, T = S.batches[rq.to];
        if (!problems.length) {
            if (!rq.reason) problems.push('no reason');
            if (rq.to === old.id) problems.push(`${rq.to} is already the incumbent of ${g}`);
            else if (rq.to !== REF && !(T && T.group === g && T.status === 'was-incumbent')) problems.push(`${rq.to}: not an earlier incumbent of ${g} (a batch of ${g} with status was-incumbent, or ${REF})`);
        }
        let result = null;
        if (!problems.length) {
            const first = S.incumbent?.id === REF ? S.incumbent : { id: REF, screen_batch: Object.values(S.batches).find(B => B.baseline)?.id, full_batch: REF, settings: refDoc.settings };
            // (2026-12-28) the restored one's latest re-runs of its baselines in this group (retest_best / retest_baseline), if any
            const latest = (f) => Object.values(S.batches).filter(x => x.group === g && f(x)).sort((x, y) => Date.parse(y.created) - Date.parse(x.created))[0]?.id;
            const refRe = rq.to === REF ? { screen: latest(x => x.rebaseline_of === REF && x.rebaseline_stages?.includes('screen')), medium: latest(x => x.rebaseline_of === REF && x.rebaseline_stages?.includes('medium')), full: latest(x => x.retest_best === REF && ['best-full', 'best-full-old'].includes(x.status)) } : {};
            const to = rq.to === REF ? { id: REF, screen_batch: refRe.screen ?? first.screen_batch, ...(refRe.medium || refRe.screen ? { medium_batch: refRe.medium ?? first.screen_batch } : {}), full_batch: refRe.full ?? first.full_batch, settings: first.settings }
                : { id: T.id, screen_batch: T.best_screen ?? T.id, ...(T.best_medium || T.best_screen ? { medium_batch: T.best_medium ?? T.id } : {}), full_batch: T.best_full ?? T.id, settings: T.settings };
            S.groups[g].incumbent = { ...JSON.parse(JSON.stringify(to)), since: now(), was: old.id, revert: { reason: rq.reason, by: rq.by ?? null, request: id } };
            ledger({ event: 'incumbent', group: g, batch: to.id, was: old.id, reason: 'revert', why: rq.reason, by: rq.by ?? null, request: id });
            event({ event: 'incumbent', group: g, batch: to.id, was: old.id, reason: 'revert', why: rq.reason });
            const O = S.batches[old.id];
            if (O) { if (O.status === 'incumbent') O.status = 'was-incumbent'; O.reverted = { at: now(), to: to.id, reason: rq.reason, request: id }; }
            const stopped = (O?.extras ?? []).filter(x => S.batches[x]?.status === 'extra-running' && !S.batches[x].exam_of);
            for (const x of stopped) S.batches[x].status = 'extra-cancelled';
            if (T) T.status = 'incumbent';
            const open = new Set(Object.entries(S.slates ?? {}).filter(([, sl]) => !sl.done).map(([k]) => k));
            const rejudged = [];
            for (const B of Object.values(S.batches)) {
                if (B.group !== g || B.extra_of || B.exam_of || B.baseline) continue;
                let back = null;
                if (B.screen?.vs === old.screen_batch && (B.status === 'waiting' || (B.status === 'rejected' && open.has(B.slate)))) back = 'screening';
                else if (B.status === 'waiting-full' && B.medium?.vs === (old.medium_batch ?? old.screen_batch)) back = 'medium-running';
                if (!back) continue;
                (B.rejudged ??= []).push({ at: now(), was: B.status, request: id, ...(back === 'screening' ? { screen: B.screen } : { medium: B.medium }) });
                if (back === 'screening') delete B.screen; else delete B.medium;
                B.status = back; rejudged.push(`${B.id} (${B.rejudged.at(-1).was} -> ${back})`);
                ledger({ event: 'rejudge', batch: B.id, group: g, was: B.rejudged.at(-1).was, now: back, vs: to.screen_batch, request: id });
            }
            const queued = Object.values(S.batches).filter(B => B.group === g && !B.extra_of && ['screen-queued', 'screening', 'medium-queued', 'medium-running', 'full-queued', 'full-running'].includes(B.status)).map(B => B.id);
            result = { incumbent: to.id, was: old.id, rejudged, extras_stopped: stopped, judged_against_it_when_done: queued };
            log(`request ${id} [${g}]: incumbent reverted ${old.id} -> ${to.id} (${rq.reason}); judged again: ${rejudged.join(', ') || '-'}; extras stopped: ${stopped.join(' ') || '-'}; ${queued.length} queued / running setups are judged against ${to.id}`);
        } else { ledger({ event: 'request-rejected', request: id, kind: rq.kind ?? null, group: g ?? null, problems }); log(`request ${id}: rejected: ${problems.join('; ')}`); }
        mkdirSync(path.join(REQUESTS, 'done'), { recursive: true });
        writeFileSync(path.join(REQUESTS, 'done', f), JSON.stringify({ ...rq, done: now(), ...(result ? { result } : { problems }) }, null, 1) + '\n');
        unlinkSync(file);
        save();
    }
}
// New code on origin/combat-climb (a merged piece): hand the running chunks back, fast-forward
// this checkout and exit 75; arena-loop.sh starts the loop again on the new commit (state resumes).
let lastFetch = 0;
function reloadCheck() {
    if (TEST) return false;
    if (!S.reload_to && Date.now() - lastFetch > 5 * 60000) {
        lastFetch = Date.now();
        try {
            git('fetch', '-q', 'origin', 'combat-climb');
            const remote = git('rev-parse', 'origin/combat-climb');
            if (remote !== COMMIT && git('merge-base', '--is-ancestor', COMMIT, remote) === '') { S.reload_to = remote; log(`new code on origin/combat-climb (${remote.slice(0, 7)}): reloading`); }
        } catch (e) { if (!/is-ancestor/.test(String(e))) log(`reload check: ${String(e.message).split('\n')[0]}`); }
    }
    if (!S.reload_to) return false;
    // the arenas never all stand empty now, so the fights under way are stopped (and fought again) instead of waited for
    try {
        if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('the checkout has local changes');
        git('merge', '-q', '--ff-only', S.reload_to);
    } catch (e) { log(`reload failed (${e.message.split('\n')[0]}): carrying on with ${COMMIT.slice(0, 7)}`); delete S.reload_to; lastFetch = Date.now() + 55 * 60000; return false; }
    event({ event: 'reload', from: COMMIT, to: S.reload_to }); ledger({ event: 'reload', from: COMMIT, to: S.reload_to });
    log(`reloading on ${S.reload_to.slice(0, 7)}`); delete S.reload_to;
    for (const w of WORKERS) if (reach(w)) { stopWorker(w, 'reload'); handBack(w, 'reload'); }
    save();
    process.exit(75);
}

// ---------------- stop ----------------
let stopping = false;
function finish(why, code = 0) {
    if (stopping) return; stopping = true;
    log(`stopping: ${why}`); ledger({ event: 'stop', why });
    for (const w of WORKERS) if (reach(w)) stopWorker(w, why); // only the loop's own workers (--only-workers)
    for (const B of Object.values(S.batches)) for (const st of Object.values(B.stages)) for (const c of st.chunks) if (c.state === 'running') c.state = 'queued';
    S.stopped = { at: now(), why }; save();
    process.exit(code);
}
process.on('SIGTERM', () => finish('SIGTERM'));
process.on('SIGINT', () => finish('SIGINT'));
process.on('uncaughtException', (e) => { log(`error: ${e.stack || e}`); finish('loop error', 1); });

// ---------------- workers.json, re-read between chunks ----------------
// workers.json is read again whenever it changes (mtime); a worker's new settings (arenas, time_scale, gates, env, ...)
// apply at the next poll: its arenas are cleaned, its chunks go back to the queue (the fights done are kept) and start
// again with the new settings. Added / enabled workers get the code before their first chunk; disabled / removed ones are
// cleaned and dropped. The primary's settings apply the same
// way (2026-12-29: the results live here, not on it); which worker is primary / fulls is read at the start only.
// A workers.json that does not parse is ignored (logged) until it does.
const RUNTIME_KEYS = ['server_up', 'idle_since', 'fails', 'cooldown_until', 'pending_push', 'host_seen', 'host_closed', 'host_ok_at', 'health_bad', 'health_ok_at', 'lost', 'needs_clean'];
let workersStamp = (() => { try { return statSync(WORKERS_FILE).mtimeMs; } catch { return 0; } })();
let workersPending = null; // the parsed new workers.json, until every change in it is applied
function reloadWorkers(live) {
    let m = 0; try { m = statSync(WORKERS_FILE).mtimeMs; } catch { return; }
    if (m !== workersStamp) {
        workersStamp = m;
        try {
            const doc = JSON.parse(readFileSync(WORKERS_FILE, 'utf8'));
            if (!Array.isArray(doc.workers) || doc.workers.some(w => !w?.name || !w.ssh || !w.dir)) throw new Error('workers[] needs name, ssh, dir');
            workersPending = doc; log('workers.json changed: applying each worker\'s change');
        } catch (e) { log(`workers.json changed but not usable (${e.message}): keeping the workers as they are`); return; }
    }
    if (!workersPending) return;
    const names = new Set([...workersPending.workers.map(w => w.name), ...live.map(w => w.name)]);
    for (const name of names) {
        const nw = workersPending.workers.find(w => w.name === name), i = live.findIndex(w => w.name === name), old = live[i];
        const strip = (w) => { const o = { ...w }; for (const k of RUNTIME_KEYS) delete o[k]; return JSON.stringify(o); };
        const want = nw && wanted(nw);
        if (old && want && strip(old) === strip(nw)) continue; // unchanged
        if (!old && !want) continue;
        if (old && running.has(name)) { stopWorker(old, 'workers.json changed'); old.server_up = false; handBack(old, 'workers.json changed'); }
        if (old && old.server_up) { stopWorker(old, 'workers.json changed'); old.server_up = false; }
        const k = CFG.workers.findIndex(w => w.name === name);
        if (nw) { if (k >= 0) CFG.workers[k] = nw; else CFG.workers.push(nw); } // merge() / batchMeta() look workers up here
        if (old && !want) {
            live.splice(i, 1); WORKERS = WORKERS.filter(w => w.name !== name);
            log(`${name}: ${nw ? 'disabled' : 'removed'} in workers.json: no more chunks there`); ledger({ event: 'worker', worker: name, change: nw ? 'disabled' : 'removed' });
            continue;
        }
        const fresh = { ...nw };
        if (old) { for (const k2 of RUNTIME_KEYS) if (old[k2] !== undefined) fresh[k2] = old[k2]; fresh.server_up = false; if (old.ssh !== nw.ssh || old.dir !== nw.dir) fresh.pending_push = true; live[i] = fresh; }
        else { fresh.pending_push = true; live.push(fresh); } // code pushed (and its arenas cleaned) at first contact
        WORKERS = [...WORKERS.filter(w => w.name !== name), fresh];
        const d = old ? Object.keys({ ...old, ...nw }).filter(x => !RUNTIME_KEYS.includes(x) && JSON.stringify(old[x]) !== JSON.stringify(nw[x])) : [];
        log(`${name}: ${old ? `settings from workers.json (${d.join(', ')}): ${nw.arenas} arenas at ${nw.time_scale ?? time_scale}x` : `added from workers.json: ${nw.arenas} arenas at ${nw.time_scale ?? time_scale}x`}`);
        ledger({ event: 'worker', worker: name, change: old ? 'updated' : 'added', fields: d, arenas: nw.arenas, time_scale: nw.time_scale ?? time_scale });
    }
    workersPending = null;
}

// (lab) the exam, once, for each group's incumbent this state has when it first runs this code (vs the incumbent
// before it; the reference has none before it)
function groupExams() {
    for (const g of GROUP_NAMES) {
        const inc = incG(g);
        if ((S.exam?.pairs ?? []).some(p => p.batch === inc.id && (p.group ?? null) === g)) continue;
        examPair(inc.id, inc.was ?? null, g);
    }
}
// ---------------- (groups) a state from before the groups: migrated once ----------------
// Every group starts from the overall incumbent (its screen batch, its full batch, its settings), with a fresh filler
// search (sigma 0.12, coordinate cursor at 0). Batches still in a screen or medium are cancelled (a screen of 50
// overall-hardest trials says little about any one group; the Tester queues setups per group now); their open slates end
// (slate-done, superseded). A setup waiting for or in a full run becomes one full-stage setup per group (how
// 'regrouped', reuse: the old batch), so every full fight it already has counts and only the missing trials run.
function migrate() {
    const inc = S.incumbent;
    S.groups = {}; S.groups_version = GROUPS.groups_version;
    for (const g of GROUP_NAMES) S.groups[g] = newGroupState(g, inc);
    const legacy = Object.values(S.batches).filter(B => !B.extra_of && !B.exam_of && !B.baseline && !B.group);
    const toFullStage = ['waiting-full', 'full-queued', 'full-running'], toCancel = ['screen-queued', 'screening', 'waiting', 'medium-queued', 'medium-running'];
    if (!argv.plan) for (const B of legacy.filter(B => [...toFullStage, 'screening', 'medium-running'].includes(B.status)))
        for (const x of [B.id, ...(B.extras ?? [])]) { try { merge(x); } catch (e) { log(`migrate: merge ${x}: ${e.message.split('\n')[0]}`); } }
    const cancelled = [], regrouped = {};
    for (const B of legacy) {
        if (toCancel.includes(B.status)) {
            B.cancelled = { at: now(), was: B.status, why: 'the lab split into situation groups: a setup is now tested per group' }; B.status = 'cancelled'; cancelled.push(B.id);
        } else if (toFullStage.includes(B.status)) {
            const into = [];
            for (const g of GROUP_NAMES) {
                const id = nextId(), d = diffOf(inc.settings, B.settings);
                const reuse = [...new Set([B.id, ...reuseFor(B.settings, id)])];
                writeBatch(id, B.settings, inc.id, `loop candidate, group ${g}: ${B.id}'s settings, regrouped (its full fights count): ${B.diff_text}`, { how: 'regrouped', group: g });
                S.batches[id] = { id, group: g, parent: inc.id, settings: B.settings, diff: d, diff_text: d.map(x => `${x.knob} ${x.from} -> ${x.to}`).join('; '), how: 'regrouped', from: B.id, reuse,
                    why: `${B.id} was ${B.status} before the groups${B.medium ? ` (medium weighted ${B.medium.wmean})` : ''}`, rank: B.medium?.wmean ?? B.screen?.wmean ?? -9, status: 'waiting-full', created: now(), stages: {} };
                S.groups[g].made = (S.groups[g].made ?? 0) + 1;
                into.push(id);
                ledger({ event: 'created', batch: id, group: g, parent: inc.id, how: 'regrouped', from: B.id, reuse, diff: d });
            }
            B.regrouped = { at: now(), was: B.status, into }; B.status = 'regrouped'; regrouped[B.id] = into;
        } else continue;
        for (const x of B.extras ?? []) if (S.batches[x]?.status === 'extra-running') S.batches[x].status = 'extra-cancelled';
    }
    for (const [id, sl] of Object.entries(S.slates ?? {})) {
        if (sl.done) continue;
        sl.done = now(); sl.superseded = 'groups';
        const Bs = sl.batches.map(b => S.batches[b]).filter(Boolean);
        event({ event: 'slate-done', group: null, slate: id, superseded: 'the lab split into situation groups: these setups were cancelled before their quick test; queue them again per group', passed: 0,
            results: Bs.map(B => ({ batch: B.id, status: B.status, why: B.why, diff: B.diff_text, screen: null })) });
    }
    const summary = Object.fromEntries(GROUP_NAMES.map(g => [g, { trials: ALL.filter(t => groupOf(t.trial_id) === g).length, screen: GR[g].screen.length, medium: GR[g].medium.length }]));
    ledger({ event: 'groups', groups_version: GROUPS.groups_version, groups: summary, from_incumbent: inc.id, cancelled, regrouped });
    event({ event: 'groups', groups: summary, from_incumbent: inc.id, cancelled: cancelled.length, regrouped });
    log(`groups: ${GROUP_NAMES.length} climbs from ${inc.id}; cancelled ${cancelled.length} screens / mediums; regrouped ${Object.keys(regrouped).join(', ') || 'none'} into per-group fulls`);
}

// ---------------- (groups) a screen picked by an older rule: re-picked once (SCREEN_PICK) ----------------
// GR already holds the new screen and medium (groupLists). The state takes them; fights already run stay and count only
// for trials still in the new lists. In-flight work is re-chunked to what is missing: a candidate's queued screen or
// medium, and the incumbent's running screen / medium extras (per worker: the new list minus what that worker already
// has and what another running extra will bring). Done chunks stay (renumbered). Judged results stay as they were.
function rechunk(st, ids, stage) {
    const done = st.chunks.filter(c => c.state === 'done');
    const fresh = chunksOf(ids, argv[`${stage}-chunk`]);
    st.chunks = [...done, ...fresh].map((c, i) => ({ ...c, n: i }));
}
// a worker that now shares another's baseline ("scores_as"): its own baseline fights still queued are not needed
function dropShared() {
    const gone = Object.values(S.batches).filter(X => X.extra_of && !X.exam_of && X.status === 'extra-running' && X.xstage !== 'full' && classOf(X.only) !== X.only);
    for (const X of gone) X.status = 'extra-cancelled';
    if (gone.length) { ledger({ event: 'baseline-shared', stopped: gone.map(X => X.id) }); log(`baseline shared: ${gone.map(X => `${X.id} (${X.only})`).join(', ')} not needed`); }
}
function respread() {
    for (const g of GROUP_NAMES) {
        const G = S.groups[g]; if (G.screen_pick === pickOf(g)) continue;
        const before = { screen: G.screen_ids ?? [], medium: G.medium_ids ?? [] };
        G.screen_ids = GR[g].screen; G.medium_ids = GR[g].medium; G.screen_pick = pickOf(g);
        const kinds = (ids) => ids.reduce((m, id) => { const k = id.split('|')[0]; m[k] = (m[k] ?? 0) + 1; return m; }, {});
        const touched = [];
        for (const B of Object.values(S.batches)) {
            if (B.group !== g || B.extra_of || B.exam_of) continue;
            for (const [stage, sts] of [['screen', ['screen-queued', 'screening']], ['medium', ['medium-queued', 'medium-running']]]) {
                if (!sts.includes(B.status) || !B.stages[stage]) continue;
                const miss = missingIds(B.id, stage, g); rechunk(B.stages[stage], miss, stage);
                if (miss.length < idsOf(stage, g).length) B.stages[stage].reused = idsOf(stage, g).length - miss.length; else delete B.stages[stage].reused;
                const open = B.stages[stage].chunks.some(c => c.state !== 'done'), started = B.stages[stage].chunks.some(c => c.state === 'done');
                B.status = open && !started ? sts[0] : sts[1];
                touched.push(`${B.id}/${stage}`);
            }
        }
        for (const owner of new Set([incOf('screen', g), incOf('medium', g)])) {
            const O = S.batches[owner]; if (!O) continue;
            const xs = (O.extras ?? []).map(x => S.batches[x]).filter(x => x && x.xgroup === g && x.status === 'extra-running' && ['screen', 'medium'].includes(x.xstage));
            for (const X of xs) {
                const stage = X.xstage, wn = X.only;
                const have = new Set(linesOfCopy(owner, X.copy ?? 0).filter(l => workerOf(l) === wn).map(lineKey));
                const pending = new Set((O.extras ?? []).map(x => S.batches[x]).filter(x => x && x.id !== X.id && x.only === wn && x.xstage === stage && (x.copy ?? 0) === (X.copy ?? 0) && x.status === 'extra-running')
                    .flatMap(x => x.stages[stage].chunks.filter(c => c.state !== 'done' || !c.merged).flatMap(c => c.ids)));
                const miss = [...new Set(expectedKeys(stage, g).filter(k => !have.has(k)).map(k => k.split('|').slice(0, 5).join('|')))].filter(id => !pending.has(id));
                rechunk(X.stages[stage], miss, stage);
                touched.push(`${X.id}/${stage}(${miss.length})`);
            }
        }
        const info = { group: g, rule: pickOf(g), screen: { before: kinds(before.screen), after: kinds(G.screen_ids), kept: G.screen_ids.filter(id => before.screen.includes(id)).length },
            medium: { before: kinds(before.medium), after: kinds(G.medium_ids), n_before: before.medium.length, n_after: G.medium_ids.length }, rechunked: touched };
        ledger({ event: 'respread', ...info });
        event({ event: 'respread', group: g, screen: info.screen.after, medium_trials: G.medium_ids.length, note: `the quick test is now spread over the group's enemy kinds (an even share each, the hardest inside each)${floorOn(g) ? `, skipping trials the reference scores under ${SCREEN_FLOOR}` : ''}; quick tests judged before were on the old screen` });
        log(`${g}: screen re-picked (${pickOf(g)}): ${JSON.stringify(info.screen.after)}, ${info.screen.kept} of ${G.screen_ids.length} kept (the rest new); medium ${before.medium.length} -> ${G.medium_ids.length}; re-chunked ${touched.join(' ') || '-'}`);
    }
}

// ---------------- (2026-12-29) the fulls worker changed (mbp-boss retired, fighen-vm is the primary): once ----------------
// Fights are compared machine for machine, so nothing fought on the old fulls worker counts toward a full here. Every
// candidate's full under way or queued starts over on the new worker (only what it already has there is left out); its
// old fights stay on disk, stamped with the old worker, and never pair with anything run on the new one. Extras and exam
// jobs pinned to the old worker stop; an exam pair not done yet runs both sides again on the new one. The groups' bests
// need their full again there too: retest_best slates (LAB.md), or, without one, covered()'s extras.
function moveFulls() {
    const was = S.full_workers ?? [LEGACY_WORKER];
    if (!FULL_W.length || JSON.stringify(was) === JSON.stringify(FULL_W)) { if (FULL_W.length) S.full_workers = [...FULL_W]; return; }
    const moved = [], stopped = [];
    for (const B of Object.values(S.batches)) {
        if (B.extra_of || B.exam_of) {
            const pinned = B.exam_of ? B.status === 'exam-running' : B.status === 'extra-running' && B.xstage === 'full';
            if (pinned && !FULL_W.includes(B.only)) { B.status = B.exam_of ? 'exam-cancelled' : 'extra-cancelled'; stopped.push(B.id); }
            continue;
        }
        if (!B.group || !GR[B.group] || !B.stages.full || !['full-queued', 'full-running'].includes(B.status)) continue;
        const ids = missingIds(B.id, 'full', B.group), all = idsOf('full', B.group).length, done = B.stages.full.chunks.filter(c => c.state === 'done').length;
        B.stages.full = { chunks: chunksOf(ids, argv['full-chunk']), ...(ids.length < all ? { reused: all - ids.length } : {}) };
        B.status = ids.length ? 'full-queued' : 'full-running';
        (B.full_moved ??= []).push({ at: now(), from: was, to: [...FULL_W], chunks_done_there: done });
        moved.push(B.id);
    }
    S.full_workers = [...FULL_W];
    ledger({ event: 'fulls-moved', from: was, to: FULL_W, restarted: moved, stopped }); event({ event: 'fulls-moved', from: was, to: FULL_W, restarted: moved, note: `full runs now run on ${FULL_W.join(', ')}; fulls under way start over there, and each group's best needs its full again there before a full is judged` });
    log(`fulls moved ${was.join(', ')} -> ${FULL_W.join(', ')}: ${moved.length} candidates' fulls start over (${moved.join(' ') || '-'}); stopped ${stopped.join(' ') || '-'}`);
}

// ---------------- main ----------------
if (existsSync(STOP_FILE)) { log(`stop file ${STOP_FILE} present: not starting (remove it to start)`); process.exit(0); }
if ((Date.now() - Date.parse(S.started)) / 3600000 > argv['max-hours']) { log(`past ${argv['max-hours']} h since ${S.started}: not starting`); process.exit(0); }
delete S.stopped;
// a clean slate: whatever ran before (a crash, a reboot) goes back to the queue
for (const B of Object.values(S.batches)) for (const st of Object.values(B.stages)) for (const c of st.chunks) if (c.state === 'running') c.state = 'queued';
// --plan (on a copy: --state-dir): migrate if needed, fill each group's queue as the first tick would, print it; no worker touched
if (argv.plan) {
    if (!S.groups) migrate();
    for (const g of GROUP_NAMES) if (!S.groups[g]) S.groups[g] = newGroupState(g, S.incumbent);
    dropShared(); respread(); moveFulls();
    if (argv['take-slates']) takeSlates(); // (--take-slates: the copy's pending slates too, as the first tick would)
    groupExams(); topUp(Number(argv['open-screeners'] ?? 1)); liftIdle();
    for (const g of GROUP_NAMES) { // the incumbent's coverage, as the tick does (every worker in workers.json)
        const I = S.batches[incG(g).screen_batch], names = WORKERS.map(w => w.name);
        if (I && !['screen-queued', 'screening'].includes(I.status)) covered(I.id, 'screen', names, g);
        if (FULL_W.length && !rerunning(g)) covered(incG(g).full_batch, 'full', FULL_W, g);
        const IM = S.batches[incOf('medium', g)];
        if (IM && GR[g].medium.length && inFlight(['waiting', 'medium-queued', 'medium-running'], g).length) covered(IM.id, 'medium', names, g);
        rebaselineDone(g);
    }
    for (const g of GROUP_NAMES) {
        const q = (st) => inFlight(st, g).map(B => `${B.id}${B.stages[{ 'full-queued': 'full', 'full-running': 'full', 'medium-queued': 'medium', 'medium-running': 'medium' }[B.status] ?? 'screen']?.reused ? `(reused ${B.stages[{ 'full-queued': 'full', 'full-running': 'full', 'medium-queued': 'medium', 'medium-running': 'medium' }[B.status] ?? 'screen'].reused})` : ''}`).join(' ') || '-';
        const ex = (stage) => (S.batches[incOf(stage, g)]?.extras ?? []).map(x => S.batches[x]).filter(x => x.xgroup === g && x.xstage === stage).map(x => `${x.id}:${x.only}:${x.stages[stage].chunks.reduce((n, c) => n + c.ids.length, 0)}`).join(' ') || '-';
        console.log(`${g}: weight ${groupWeight(g).toFixed(3)} (incumbent ${incG(g).id} loses ${groupLoss(g).toFixed(3)} a trial); screens ${q(['screen-queued', 'screening'])}; mediums ${q(['medium-queued', 'medium-running'])}; fulls ${q(['full-queued', 'full-running'])}; waiting-full ${q(['waiting-full'])}`);
        console.log(`   incumbent extras: screen ${ex('screen')}; medium ${ex('medium')}`);
    }
    const order = []; const W = { name: FULL_W[0] ?? PRIMARY?.name ?? 'primary', prefer: 'full' }, saved = JSON.parse(JSON.stringify(Object.fromEntries(GROUP_NAMES.map(g => [g, S.groups[g].served ?? 0])))), savedTurn = S.exam_turn?.[W.name];
    for (let i = 0; i < 12; i++) { const nx = nextChunk(W); if (!nx) break; const B = S.batches[nx[0]]; nx[2].state = 'running'; (S.exam_turn ??= {})[W.name] = nx[1] === 'exam'; const g = groupOfBatch(B); if (g) S.groups[g].served = (S.groups[g].served ?? 0) + nx[2].ids.length * (nx[1] === 'full' ? FULL_REPEATS : 1); order.push(`${nx[0]}${g ? `[${g}]` : ''}/${nx[1]}#${nx[2].n}`); }
    console.log(`the fulls worker's next chunks: ${order.join(', ')}`);
    for (const B of Object.values(S.batches)) for (const st of Object.values(B.stages)) for (const c of st.chunks) if (c.state === 'running') c.state = 'queued';
    for (const g of GROUP_NAMES) S.groups[g].served = saved[g];
    S.exam_turn[W.name] = savedTurn;
    save(); process.exit(0);
}
const live = [];
for (const w of WORKERS) {
    if (!reach(w)) { log(`${w.name}: unreachable now (tried again each poll)`); live.push(w); w.pending_push = true; continue; }
    try { pushCode(w); stopWorker(w, 'start of the loop'); live.push(w); log(`${w.name}: code ${COMMIT.slice(0, 7)}, harness ${HH} ok`); }
    catch (e) { log(`${w.name}: not used: ${e.message.split('\n')[0]}`); }
}
if (!live.length) { log('no worker usable'); process.exit(1); }
if (!S.groups) migrate();
for (const g of GROUP_NAMES) if (!S.groups[g]) { // a group added to groups.json since: from the overall start
    const first = S.incumbent ?? { id: REF, screen_batch: Object.values(S.batches).find(B => B.baseline)?.id, full_batch: REF, settings: refDoc.settings };
    S.groups[g] = newGroupState(g, first); ledger({ event: 'group-added', group: g, from_incumbent: first.id }); log(`group ${g}: new, from ${first.id}`);
}
dropShared();
respread();
moveFulls();
groupExams();
takeSlates(); // (2026-12-29) before the first tick: a pending retest_best is there before covered() looks at the best's full
save();
let lastTotal = null; const t0 = Date.now(); const hist = []; // [time, total fights merged by the loop]
S.last_progress = Date.now();
while (!stopping) {
    try {
        if (existsSync(STOP_FILE)) finish(`stop file (${STOP_FILE})`);
        if ((Date.now() - Date.parse(S.started)) / 3600000 > argv['max-hours']) finish(`past ${argv['max-hours']} h`);
        reloadWorkers(live);
        const gates = {};
        for (const w of live) {
            const cur = running.get(w.name);
            const g = gate(w, !!cur); gates[w.name] = g;
            const up = g.why !== 'unreachable';
            S.unreachable ??= {}; if (up) delete S.unreachable[w.name]; else S.unreachable[w.name] ??= Date.now();
            if (up && w.pending_push) { try { pushCode(w); w.pending_push = false; stopWorker(w, 'first contact'); } catch (e) { g.open = false; g.why = 'push failed'; } }
            S.unusable ??= {}; S.unusable_why ??= {}; if (g.open || g.health) { /* (closed for production's health: it comes back, so not down) */ delete S.unusable[w.name]; delete S.unusable_why[w.name]; } else { S.unusable[w.name] ??= Date.now(); S.unusable_why[w.name] = g.why; }
            if (up) { w.lost = 0; if (w.needs_clean) { stopWorker(w, 'back after a lost connection'); w.needs_clean = false; w.server_up = false; } }
            if (cur) {
                const pool = up ? (() => { try { return poolOf(w); } catch { return null; } })() : null;
                const trip = up ? tripOf(w) : null;
                const voidAll = (jobs, ok_at, why) => { for (const j of jobs) voidRun(w, j.batch, j.stage, chunkOf(j), Math.max(j.started, ok_at || j.started), why); };
                if (Number.isFinite(pool?.unassigned)) cur.backlog = pool.unassigned;
                if (trip && Date.parse(trip.at) >= cur.started - 5000) {
                    log(`${w.name}: its guard stopped the arenas: ${trip.reason}`); ledger({ event: 'guard', worker: w.name, reason: trip.reason });
                    if (w.guard?.latch && /memory|swap/.test(trip.reason)) { const k = `${w.name}|${nightKey()}`; S.nights[k] = { ...(S.nights[k] ?? {}), tripped: trip.reason }; }
                    const jobs = handBack(w, trip.reason);
                    if (w.health && !/loop is gone/.test(trip.reason)) stepArenas(w, 1, trip.reason);
                    if (trip.health) voidAll(jobs, Date.parse(trip.ok_at), trip.reason);
                } else if (!up && (w.lost = (w.lost ?? 0) + 1) < 3) {
                    log(`${w.name}: not reached (${w.lost} of 3 before its chunks are handed back)`); // (2026-12-29) a network blip: the chunks run on there
                } else if (!up || !g.open) {
                    if (up) stopWorker(w, g.why); else w.needs_clean = true; // (what still runs there is stopped at the next contact, before a new chunk)
                    const jobs = handBack(w, g.why);
                    if (g.health) { stepArenas(w, 1, g.why); voidAll(jobs, w.health_ok_at, g.why); }
                    // (2026-12-29) handed back for its host: the fights that ended after the last good host read were fought
                    // on an overloaded machine (mbp-boss 2026-12-28: RED died in 2-12 s): voided, so the chunks fight them again
                    if (g.host) voidAll(jobs, w.host_ok_at, `host over its limits: ${g.why}`);
                } else if (pool) {
                    for (const j of cur.jobs.filter(j => pool.done.has(j.id))) {
                        const c = chunkOf(j);
                        cur.jobs.splice(cur.jobs.indexOf(j), 1);
                        // ended while the host or production read over its limits once (another read would have handed it back):
                        // its last fights are voided the same way and the chunk goes round again (the earlier ones are kept)
                        if (w.host_closed >= 1 || w.health_bad >= 1) {
                            c.state = 'queued';
                            if (w.host_closed >= 1) voidAll([j], w.host_ok_at, 'host over its limits at the chunk\'s end'); else voidAll([j], w.health_ok_at, 'Studio slow at the chunk\'s end');
                        } else { c.state = 'done'; w.fails = 0; log(`${w.name}: ${j.batch} ${j.stage} chunk ${j.n} finished (${Math.round((Date.now() - j.started) / 60000)} min)`); }
                    }
                    if (!pool.alive) { // it ends by itself only with nothing left to fight
                        if (cur.jobs.length) { stopWorker(w, 'its pool ended'); handBack(w, 'its pool ended'); w.server_up = false; w.fails = (w.fails ?? 0) + 1; if (w.fails >= 3) w.cooldown_until = Date.now() + 15 * 60000; }
                        else running.delete(w.name);
                    }
                }
            }
        }
        // merge what ran, then finish stages
        const active = new Set([...running.values()].flatMap(r => r.jobs.map(j => j.batch)));
        for (const B of Object.values(S.batches)) for (const [stage, st] of Object.entries(B.stages)) if (st.chunks.some(c => c.state === 'done' && !c.merged)) { active.add(B.id); }
        let total = 0;
        for (const b of active) {
            if (S.batches[b].exam_of) mergeExam(b); else merge(b);
            for (const st of Object.values(S.batches[b].stages)) for (const c of st.chunks) if (c.state === 'done') c.merged = true;
        }
        // each group's incumbent: its screen on every worker, its full on the fulls workers (extras for what is missing)
        failStranded();
        const reachable = live.filter(w => !stranded(w.name)).map(w => w.name); // (a worker down for long: no extras pinned to it)
        for (const g of GROUP_NAMES) {
            const I = S.batches[incG(g).screen_batch];
            if (I && !['screen-queued', 'screening'].includes(I.status)) covered(I.id, 'screen', reachable, g);
            if (FULL_W.length && !rerunning(g) && !FULL_W.some(stranded)) covered(incG(g).full_batch, 'full', FULL_W, g);
            // its medium on every worker too, while a medium of the group is wanted (waiting, queued or running)
            const IM = S.batches[incOf('medium', g)];
            if (IM && GR[g].medium.length && !['screen-queued', 'screening'].includes(IM.status) && inFlight(['waiting', 'medium-queued', 'medium-running'], g).length) covered(IM.id, 'medium', reachable, g);
            rebaselineDone(g);
        }
        for (const B of Object.values(S.batches)) {
            const g = B.group && GR[B.group] ? B.group : null;
            if (!B.exam_of && !B.extra_of && !B.baseline && !g) continue; // a batch from before the groups, or of a group not climbed in this run
            const incScreen = g ? S.batches[incG(g).screen_batch] : null;
            const baselineReady = !incScreen || incScreen.id === B.id || !['screen-queued', 'screening'].includes(incScreen.status);
            if (B.exam_of) { if (B.status === 'exam-running' && B.stages.exam.chunks.every(c => c.state === 'done' && c.merged) && stageComplete(B.id, 'exam')) { B.status = 'exam-done'; ledger({ event: 'exam-job-done', batch: B.id, of: B.exam_of, fights: S.counts?.[B.id] ?? 0 }); log(`${B.id}: done`); } continue; }
            if (B.extra_of) { if (B.status === 'extra-running' && Object.values(B.stages).every(st => st.chunks.every(c => c.state === 'done' && c.merged))) { B.status = 'extra-done'; ledger({ event: 'extra-done', batch: B.id }); log(`${B.id}: done`); } continue; }
            if (B.baseline) { if (B.status === 'screening' && stageComplete(B.id, 'screen')) evaluate(B.id, 'screen'); continue; }
            if (B.status === 'screening' && baselineReady && !incPending('screen', B.workers, g) && stageComplete(B.id, 'screen')) evaluate(B.id, 'screen');
            if (B.status === 'medium-running' && baselineReady && !incPending('medium', B.workers, g) && stageComplete(B.id, 'medium')) evaluate(B.id, 'medium');
            if (B.status === 'full-running' && !incPending('full', null, g) && (B.retest_best || !inFlight(['full-queued', 'full-running'], g).some(x => x.retest_best)) && stageComplete(B.id, 'full')) evaluate(B.id, 'full'); // a candidate's full waits for a re-run of the best's full
        }
        examsDone();
        // progress: fights merged over all batches the loop has run
        total = Object.values(S.counts ?? {}).reduce((a, b) => a + b, 0);
        if (lastTotal === null || total > lastTotal) { if (lastTotal !== null) S.last_progress = Date.now(); lastTotal = total; }
        hist.push([Date.now(), total]); while (hist.length && hist[0][0] < Date.now() - 3600000) hist.shift();
        const wantWork = Object.values(S.batches).some(B => ['screen-queued', 'screening', 'waiting', 'medium-queued', 'medium-running', 'waiting-full', 'full-queued', 'full-running', 'extra-running', 'exam-running'].includes(B.status));
        const fighting = [...running.values()].some(r => r.jobs.length);
        if (!fighting && (!wantWork || Object.values(gates).some(g => g.health))) S.last_progress = Date.now(); // (waiting for production to be well again is no stall)
        if (Date.now() - S.last_progress > argv['stall-minutes'] * 60000) finish(`no new fight in ${argv['stall-minutes']} min`);
        if ((S.bad_stages ?? 0) >= 3) finish('3 stages in a row failed');
        // new work, then hand it out
        takeRequests(); takeSlates(); slatesDone(); liftIdle();
        // (2026-12-29) again here: a worker whose chunk ended in this very tick gets its workers.json change now. Applied only
        // at the top of a tick, a busy worker got its next chunk first and the change never landed (fighen-mac, 20 min)
        reloadWorkers(live);
        reloadCheck();
        // a worker gets more chunks while fewer than two fights an arena wait there, so no arena stands empty between chunks
        const thirsty = (w) => (running.get(w.name)?.backlog ?? 0) < 2 * arenasOf(w);
        const free = live.filter(w => gates[w.name]?.open && thirsty(w));
        topUp(free.filter(w => w.prefer !== 'full').length + (inFlight(['full-queued', 'full-running']).length ? 0 : free.filter(w => w.prefer === 'full').length));
        for (const w of free) if (w.health && S.health?.[w.name]?.step && Date.now() - S.health[w.name].at > STEP_UP_MS) stepArenas(w, -1, '6 h without trouble');
        for (const w of free) {
            if (w.cooldown_until && Date.now() < w.cooldown_until) continue;
            for (let k = 0; k < 6 && thirsty(w); k++) {
                const nx = nextChunk(w);
                if (!nx) { if (running.get(w.name)?.jobs.length) break; if (w.server_up && Date.now() - (w.idle_since ??= Date.now()) > 10 * 60000) { running.delete(w.name); stopWorker(w, 'nothing to run'); w.server_up = false; } break; }
                const [b, stage, c] = nx;
                try { ensureCode(w); startChunk(w, b, stage, c); w.server_up = true; w.idle_since = null; w.fails = 0; S.start_fails = 0; }
                catch (e) {
                    c.state = 'queued';
                    if (running.has(w.name)) { log(`${w.name}: ${b} ${stage} chunk ${c.n} not queued: ${e.message.split('\n')[0]}`); break; } // the ones it has fight on
                    w.fails = (w.fails ?? 0) + 1; S.start_fails = (S.start_fails ?? 0) + 1;
                    log(`${w.name}: start failed (${w.fails}): ${e.message.split('\n')[0]}`); stopWorker(w, 'start failed');
                    if (w.fails >= 3) { w.cooldown_until = Date.now() + 15 * 60000; log(`${w.name}: 3 failed starts: resting 15 min`); }
                    if (S.start_fails >= 9) finish('9 failed chunk starts in a row');
                    break;
                }
            }
        }
        // workers whose gate closed with no chunk: make sure nothing of ours runs there (once)
        for (const w of live) if (!running.has(w.name) && gates[w.name] && !gates[w.name].open && gates[w.name].why !== 'unreachable' && w.server_up) { stopWorker(w, gates[w.name].why); w.server_up = false; }
        const rate = hist.length > 1 && hist.at(-1)[0] - hist[0][0] > 300000 ? Math.round((hist.at(-1)[1] - hist[0][1]) / ((hist.at(-1)[0] - hist[0][0]) / 3600000)) : null;
        S.rate_last_hour = rate; S.errors = 0; S.rng = rngState; save();
        const q = (st) => Object.values(S.batches).reduce((n, B) => n + (B.stages[st]?.chunks.filter(c => c.state === 'queued').length ?? 0), 0);
        log(`${total} loop fights${rate !== null ? `, ${rate}/h last hour` : ''}; running ${[...running].filter(([, v]) => v.jobs.length).map(([k, v]) => `${k}:${v.jobs.map(j => `${j.batch}/${j.stage}#${j.n}`).join(',')}`).join(' ') || '-'}; queued chunks screen ${q('screen')} medium ${q('medium')} full ${q('full')}${q('exam') ? ` exam ${q('exam')}` : ''}; ` +
            `closed ${Object.entries(gates).filter(([, g]) => !g.open).map(([k, g]) => `${k} (${g.why})`).join(', ') || '-'}; ` +
            `groups ${GROUP_NAMES.map(g => `${g}:${incG(g).id}/${S.groups[g].served ?? 0}`).join(' ')}`);
        if (TEST && !wantWork && ![...running.values()].some(r => r.jobs.length)) finish('test done');
    } catch (e) {
        S.errors = (S.errors ?? 0) + 1; log(`tick error ${S.errors}: ${e.stack || e}`); save();
        if (S.errors >= 5) finish('5 errors in a row', 1);
    }
    await new Promise(r => setTimeout(r, argv.poll * 1000));
}
