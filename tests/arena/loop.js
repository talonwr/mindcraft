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
// 2. Screen = the 50 hardest trials by the reference (suite.js screenTrials), on ONE fixed seed set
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
//    full chunks, the others screens; lines are merged into the primary's results/<batch>/trials.jsonl (+ meta.json),
//    which the dashboard reads.
// 6. Stops after --max-hours (72) from its first start, on repeated errors, after --stall-minutes (45) with no new
//    fight, or on the stop file; on stopping every worker's arena processes are cleaned (worker-clean.sh).
// Locked files are not changed: this only drives bulk.js and reads score.js.

import { spawnSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, copyFileSync, renameSync, statSync } from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { trials, seedOf, screenTrials, harnessHash, expectedHarnessHash, validateBatch, SUITE } from './suite.js';
import * as SUITE_MOD from './suite.js';
import { readdirSync } from 'fs';
import { trialScore, trialScores, NORTH } from './score.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '../..');
const argv = { poll: 30, 'max-hours': 72, 'stall-minutes': 45, 'screen-chunk': 25, 'full-chunk': 48, 'screen-margin': 0.01, 'max-waiting': 3, 'max-fulls': 2,
    'medium-chunk': 25, 'max-mediums': 4, 'medium-margin': 0, 'medium-ci-floor': -0.04, 'exam-chunk': 48, 'exam-order': 'after-fulls' }; // (Red 2026-12-22: running fulls first; an exam waits behind them)
// medium pass: paired mean > medium-margin AND weighted > medium-margin AND the 95% CI's lower bound > medium-ci-floor.
// Why -0.04 and not -0.01: a medium fight's paired difference has sd ~0.33 on these trials (measured 2026-12-22 on
// loop-0015 / loop-0032's full fights vs the reference, same seeds, mid-range trials), so over 300 trials the CI is
// +-0.038; a floor of -0.01 would need a mean of +0.028, about 3x the effects fulls are finding (+0.008..+0.010), and
// would pass a true +0.01 only ~1 time in 6. Waiting-full setups go to the full run best medium first.
for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, ''), v = process.argv[i + 1];
    if (['status', 'test', 'ignore-window', 'dry', 'no-ref-sync'].includes(k)) argv[k] = true;
    else { argv[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v; i++; }
}
const TEST = !!argv.test;
const STATE_DIR = path.join(here, 'results', TEST ? (argv.prefix ? `loop-test-${argv.prefix}` : 'loop-test') : 'loop');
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
const time_scale = Number(argv['time-scale'] ?? JSON.parse(readFileSync(path.join(here, 'workers.json'), 'utf8')).time_scale ?? 10);
// a worker's own time_scale (workers.json) wins: fighen-vm's x86 bots fall behind at 10x (paired score -0.22 vs mbp-boss), match at 5x

// ---------------- workers ----------------
const WORKERS_FILE = path.join(here, 'workers.json');
const CFG = JSON.parse(readFileSync(WORKERS_FILE, 'utf8'));
const wanted = (w) => !w.disabled && w.loop !== false && (!argv['only-workers'] || String(argv['only-workers']).split(',').includes(w.name));
let WORKERS = CFG.workers.filter(wanted);
const PRIMARY = CFG.workers.find(w => w.primary);
const PATHX = 'export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin;';
const nodeOf = (w) => w.node ?? '/opt/homebrew/opt/node@22/bin/node';
const envOf = (w) => Object.entries({ ARENA_HOME: w.home, ...(w.env ?? {}) }).map(([k, v]) => `export ${k}="${String(v).replace(/^~\//, '$HOME/')}";`).join(' ');

function sh(w, cmd, { timeout = 60000, ok = false, input } = {}) {
    const full = `${PATHX} ${cmd}`;
    const r = w.local
        ? spawnSync('/bin/bash', ['-c', `cd "$HOME" && ${full}`], { encoding: 'utf8', timeout, input, maxBuffer: 512 * 1024 * 1024 })
        : spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', w.ssh, full], { encoding: 'utf8', timeout, input, maxBuffer: 512 * 1024 * 1024 });
    if (r.status !== 0 && !ok) throw new Error(`${w.name}: ${cmd.slice(0, 100)}: ${(r.stderr || '').trim().slice(0, 300) || r.error || `exit ${r.status}`}`);
    return (r.stdout || '').trim();
}
const reach = (w) => { try { return sh(w, 'echo up', { timeout: 20000 }) === 'up'; } catch { return false; } };
const rsyncFrom = (w, remote, local) => {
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
    console.log(`started ${S.started}; incumbent ${S.incumbent.id} (screen ${S.incumbent.screen_batch}, full ${S.incumbent.full_batch}); sigma ${S.opt.sigma.toFixed(3)}; ${Object.keys(S.batches).length} batches`);
    for (const b of Object.values(S.batches)) console.log(`  ${b.id.padEnd(14)} ${b.status.padEnd(15)} parent ${String(b.parent).padEnd(10)} screen ${b.screen ? b.screen.wmean.toFixed(3) : '-'} medium ${b.medium ? `${b.medium.mean.toFixed(3)} w ${b.medium.wmean.toFixed(3)}` : '-'} full ${b.full ? `${b.full.mean.toFixed(3)} [${b.full.ci.map(x => x.toFixed(3)).join(', ')}]` : '-'}  ${b.diff_text ?? ''}`);
    process.exit(0);
}

// ---------------- the reference, difficulty, the screen ----------------
const localRes = (b) => path.join(here, 'results', b, 'trials.jsonl');
const readLines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
if (!argv['no-ref-sync'] && PRIMARY) rsyncFrom(PRIMARY, `${PRIMARY.dir}/tests/arena/results/${REF}/trials.jsonl`, localRes(REF));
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
function move(s, k, dir = 0) {
    const cur = get(s, k.path) ?? k.default;
    if (k.type === 'boolean') return !cur;
    if (k.type === 'enum') { const o = k.enum.filter(x => x !== cur); return o[Math.floor(rnd() * o.length)]; }
    const range = k.max - k.min;
    let d = (dir || (rnd() < 0.5 ? -1 : 1)) * Math.max(0.3, Math.abs(gauss())) * S.opt.sigma * range;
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
function propose(parent) {
    for (let attempt = 0; attempt < 200; attempt++) {
        const s = JSON.parse(JSON.stringify(parent));
        const live = KNOBS.filter(k => relevant(parent, k));
        let how;
        if (rnd() < 0.4) { // coordinate search: one knob, both directions in turn, then the next knob
            const c = S.opt.coord; const k = live[c.i % live.length];
            set(s, k.path, move(s, k, c.dir)); how = `coordinate ${key(k.path)} ${c.dir > 0 ? '+' : '-'}`;
            if (c.dir > 0) c.dir = -1; else { c.dir = 1; c.i++; }
        } else { // random perturbation of 1-3 knobs
            const n = rnd() < 0.5 ? 1 : rnd() < 0.6 ? 2 : 3, picked = new Set();
            while (picked.size < Math.min(n, live.length)) picked.add(live[Math.floor(rnd() * live.length)]);
            for (const k of picked) set(s, k.path, move(s, k));
            how = `random ${picked.size}`;
        }
        fix(s);
        const sig = JSON.stringify(s);
        if (S.seen.includes(sig) || !diffOf(parent, s).length) continue;
        S.seen.push(sig);
        return { settings: s, how };
    }
    throw new Error('optimizer: no new candidate in 200 tries');
}

// ---------------- init ----------------
const SCREEN_IDS = (() => {
    if (S?.screen_ids) return S.screen_ids;
    if (!refScores.size) throw new Error(`no reference results in ${localRes(REF)}`);
    let ids = screenTrials(ALL, refScores).map(t => t.trial_id);
    if (TEST) ids = ids.slice(0, argv['screen-size'] ?? 2);
    return ids;
})();
const FULL_IDS = TEST ? (S?.full_ids ?? [...refScores.keys()].filter(id => !SCREEN_IDS.includes(id)).slice(0, argv['full-size'] ?? 2)) : ALL_IDS;
const FULL_REPEATS = TEST ? 1 : SUITE.repeats;
// (lab) the medium list: not in the screen; the reference's mean on it between 0.1 and 0.9 (it can move either way);
// round-robin over the scenarios (suite order), inside each the highest difficulty weight (lowest reference mean)
// first, ties by trial_id; up to --medium-size (300; --test 2). Picked once and kept in the state (S.medium_ids).
function pickMedium(n) {
    const screen = new Set(SCREEN_IDS), by = new Map();
    for (const t of ALL) {
        const m = refScores.get(t.trial_id);
        if (screen.has(t.trial_id) || m === undefined || !(m > 0.1 && m < 0.9)) continue;
        by.set(t.scenario, [...(by.get(t.scenario) ?? []), t.trial_id]);
    }
    const lists = [...by.values()].map(l => l.sort((a, b) => (weight(b) - weight(a)) || (a < b ? -1 : a > b ? 1 : 0)));
    const out = [];
    for (let i = 0; out.length < n; i++) { let any = false; for (const l of lists) if (i < l.length && out.length < n) { out.push(l[i]); any = true; } if (!any) break; }
    return out;
}
const MEDIUM_IDS = S?.medium_ids ?? pickMedium(argv['medium-size'] ?? (TEST ? 2 : 300));
// (lab) the exam: the whole suite (--test: the test's full trials) x suite.json exam.repeats on the exam seed set
const EXAM_IDS = TEST ? FULL_IDS : ALL_IDS;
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
function newBatch(id, settings, parent, how, extra = {}) {
    const d = diffOf(S.batches[parent]?.settings ?? refDoc.settings, settings);
    const diff_text = d.map(x => `${x.knob} ${x.from} -> ${x.to}`).join('; ');
    writeBatch(id, settings, parent, `loop candidate (parent ${parent}): ${diff_text || 'the reference settings'}`, { how });
    S.batches[id] = { id, parent, settings, diff: d, diff_text, how, ...extra, status: 'screen-queued', created: now(), stages: { screen: { chunks: chunksOf(SCREEN_IDS, argv['screen-chunk']) } } };
    ledger({ event: 'created', batch: id, parent, how, diff: d });
}
if (!S) {
    rngState = 20261221;
    S = { started: now(), test: TEST, screen_ids: SCREEN_IDS, full_ids: TEST ? FULL_IDS : undefined, screen_seed_set: SCREEN_SEED_SET, full_seed_set: FULL_SEED_SET,
        medium_ids: MEDIUM_IDS, medium_seed_set: MEDIUM_SEED_SET,
        next: 0, rng: rngState, opt: { sigma: 0.12, coord: { i: 0, dir: 1 } }, seen: [JSON.stringify(refDoc.settings)], batches: {},
        incumbent: null, nights: {}, errors: 0, fights_seen: 0, last_progress: Date.now() };
    const base = nextId(); // the incumbent's screen on the screen seeds: the reference's settings
    S.batches[base] = { id: base, parent: REF, settings: refDoc.settings, diff: [], diff_text: '', how: 'baseline', status: 'screen-queued', created: now(), baseline: true,
        stages: { screen: { chunks: chunksOf(SCREEN_IDS, argv['screen-chunk']) } } };
    writeBatch(base, refDoc.settings, REF, `loop baseline: the reference's settings on the loop's screen seeds (${SCREEN_SEED_SET})`, { how: 'baseline' });
    S.incumbent = { id: REF, screen_batch: base, full_batch: REF, settings: refDoc.settings, since: now() };
    ledger({ event: 'start', screen_ids: SCREEN_IDS, screen_seed_set: SCREEN_SEED_SET, full_seed_set: FULL_SEED_SET, incumbent: REF, test: TEST });
    save();
}
rngState = S.rng;
const mediumSpread = () => { const c = {}; for (const id of MEDIUM_IDS) { const k = id.split('|')[0]; c[k] = (c[k] ?? 0) + 1; } return c; };
if (!S.medium_ids && !argv.dry) { // a state from before the medium stage: the list is picked now, once
    S.medium_ids = MEDIUM_IDS; S.medium_seed_set = MEDIUM_SEED_SET;
    ledger({ event: 'medium-list', medium_ids: MEDIUM_IDS, medium_seed_set: MEDIUM_SEED_SET, spread: mediumSpread() });
}
log(`loop ${TEST ? '(TEST) ' : ''}started ${S.started}; incumbent ${S.incumbent.id}; screen ${SCREEN_IDS.length} trials (${SCREEN_SEED_SET}); medium ${MEDIUM_IDS.length} (${MEDIUM_SEED_SET}); full ${FULL_IDS.length} x ${FULL_REPEATS} (${FULL_SEED_SET}); workers ${WORKERS.map(w => `${w.name}:${w.arenas}`).join(' ')}; reference ${refLines.length} fights`);
if (argv.dry) {
    console.log(`medium ${MEDIUM_IDS.length} trials${S.medium_ids ? ' (from the state)' : ' (would be picked now)'}: ${JSON.stringify(mediumSpread())}`);
    console.log(`medium reference means: min ${Math.min(...MEDIUM_IDS.map(id => refScores.get(id))).toFixed(3)} max ${Math.max(...MEDIUM_IDS.map(id => refScores.get(id))).toFixed(3)}; in the screen: ${MEDIUM_IDS.filter(id => SCREEN_IDS.includes(id)).length}`);
    for (let i = 0; i < 5; i++) { const c = propose(S.incumbent.settings); console.log(c.how, JSON.stringify(diffOf(S.incumbent.settings, c.settings))); } process.exit(0); }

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
    if (w.host_gate && !busy) { const h = hostGate(w); if (!h.open) return h; } // before a chunk only: a running chunk finishes
    try {
        if (w.gate === 'idle') {
            const out = sh(w, `ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'; pmset -g batt | head -1; memory_pressure | tail -1`, { timeout: 20000 });
            const [idle, batt, mem] = out.split('\n');
            const why = [];
            if (!/AC Power/.test(batt)) why.push('on battery');
            if (!(Number(idle) > (w.min_idle_s ?? 600))) why.push(`in use (idle ${idle}s)`);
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
function hostGate(w) {
    const g = w.host_gate;
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', g.ssh, 'cat /proc/loadavg; grep MemAvailable /proc/meminfo'], { encoding: 'utf8', timeout: 30000 });
    const load = Number((r.stdout || '').split(/\s+/)[0]), avail = Math.round(Number((/MemAvailable:\s+(\d+)/.exec(r.stdout || '') || [])[1]) / 1024);
    if (r.status !== 0 || !Number.isFinite(load) || !Number.isFinite(avail)) return { open: false, why: `host ${g.ssh} not read` };
    w.host_seen = { load, avail_mb: avail };
    const why = [];
    if (g.max_load1 !== undefined && load > g.max_load1) why.push(`host load ${load} > ${g.max_load1}`);
    if (g.min_avail_mb !== undefined && avail < g.min_avail_mb) why.push(`host memory available ${avail} MB < ${g.min_avail_mb}`);
    return { open: !why.length, why: why.join(', ') };
}
function guardEnv(w) {
    const g = w.guard ?? {}, e = [];
    if (g.min_free_pct) e.push(`GUARD_MIN_FREE=${g.min_free_pct}`);
    if (g.swap_mb) { e.push(`GUARD_SWAP_MB=${g.swap_mb}`); const b = S.nights[`${w.name}|${nightKey()}`]?.swap_base; if (b !== undefined) e.push(`GUARD_SWAP_BASE_MB=${Math.round(b)}`); }
    if (w.window && !argv['ignore-window']) e.push(`GUARD_UNTIL=${windowEnd(w.window)}`);
    if (w.gate === 'idle') e.push('GUARD_IDLE=1');
    e.push(`GUARD_IDLE_MIN=${g.idle_min ?? 15}`);
    return e.join(' ');
}

// ---------------- chunks ----------------
const resDir = (w, b) => `${wdir(w)}/tests/arena/results/${b}`;
const running = new Map(); // worker name -> { batch, stage, n, started }
function startChunk(w, b, stage, c) {
    const B = S.batches[b];
    const doc = readFileSync(path.join(here, 'batches', `${b}.json`), 'utf8');
    sh(w, `cat > ${wdir(w)}/tests/arena/batches/${b}.json`, { input: doc });
    const rel = `tests/arena/results/${b}`, f = `${rel}/chunk-${stage}-${c.n}.txt`;
    const ids = c.ids.map(x => `'${x}'`).join(' ');
    // bulk.js knows two stages: a medium chunk is a screen-stage run on the medium seed set; an exam chunk is --exam
    // (its own seeds from suite.json, results to exam.jsonl, plan-exam.json); the chunk file names the trials
    const seeds = stage === 'exam' ? ' --exam' : ` --seed-set ${{ screen: SCREEN_SEED_SET, medium: MEDIUM_SEED_SET, full: FULL_SEED_SET }[stage]}`;
    const planSize = { screen: SCREEN_IDS.length, medium: MEDIUM_IDS.length, full: FULL_IDS.length * FULL_REPEATS, exam: EXAM_IDS.length * EXAM_REPEATS }[stage];
    const kind = TEST ? ' --kind test' : stage === 'exam' ? ' --kind exam' : '';
    // the Mini's night: its swap baseline, taken before its first arena of the night
    if (w.guard?.swap_mb) { const k = `${w.name}|${nightKey()}`; S.nights[k] ??= {}; if (S.nights[k].swap_base === undefined) S.nights[k].swap_base = memOf(w).swap; }
    const bulk = `${nodeOf(w)} "$PWD/tests/arena/bulk.js" --batch ${b} --stage ${stage === 'full' ? 'full' : 'screen'} --only-file ${f} --workers ${w.arenas} --first-slot ${w.first_slot ?? 1} ` +
        `--time-scale ${w.time_scale ?? time_scale}${seeds}${stage === 'full' ? ` --repeats ${FULL_REPEATS}` : ''} --plan-size ${planSize}${kind}`;
    sh(w, `cd ${wdir(w)} && ${envOf(w)} mkdir -p ${rel} && printf '%s\\n' ${ids} > ${f} && rm -f "$ARENA_HOME/guard-trip.json" && ` +
        `(tests/arena/server.sh status | grep -q '^running' || tests/arena/server.sh start >> ${rel}/loop-${w.name}.log 2>&1) && ` +
        `(nohup ${bulk} >> ${rel}/loop-${w.name}.log 2>&1 & echo $! > "$ARENA_HOME/loop-bulk.pid") && sleep 1 && ` +
        `( [ -f "$ARENA_HOME/loop-guard.pid" ] && kill $(cat "$ARENA_HOME/loop-guard.pid") 2>/dev/null; true ) && ` +
        `(nohup env ${guardEnv(w)} tests/arena/worker-guard.sh > /dev/null 2>&1 &) && ` +
        (w.caffeinate ? `(nohup caffeinate -i -w $(cat "$ARENA_HOME/loop-bulk.pid") >/dev/null 2>&1 & echo $! > "$ARENA_HOME/loop-caff.pid"); ` : '') + 'true', { timeout: 240000 });
    c.state = 'running'; c.worker = w.name; c.started = now(); c.merged = false;
    B.workers = [...new Set([...(B.workers ?? []), w.name])];
    if (stage === 'screen' && B.status === 'screen-queued') B.status = 'screening';
    if (stage === 'medium' && B.status === 'medium-queued') { B.status = 'medium-running'; B.medium_started ??= now(); }
    if (stage === 'full' && B.status === 'full-queued') { B.status = 'full-running'; B.full_started ??= now(); }
    running.set(w.name, { batch: b, stage, n: c.n, started: Date.now() });
    log(`${w.name}: ${b} ${stage} chunk ${c.n} (${c.ids.length} trials${stage === 'full' ? ` x ${FULL_REPEATS}` : ''}) on ${w.arenas} arenas`);
}
const bulkAlive = (w) => sh(w, `${envOf(w)} [ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo yes || echo no`, { timeout: 20000 }) === 'yes';
const tripOf = (w) => { try { const t = sh(w, `${envOf(w)} cat "$ARENA_HOME/guard-trip.json" 2>/dev/null || true`, { timeout: 20000 }); return t ? JSON.parse(t) : null; } catch { return null; } };

// ---------------- results: pull, merge into the primary, score ----------------
// a line is one fight: when it ended, which trial, which arena (the same trial and seed may run on two machines, and
// the primary's copy holds every worker's lines); each line is stamped with the worker that ran it
const lineId = (r) => `${r.at}|${r.trial_id}|${r.slot}`;
const lineKey = (r) => `${r.trial_id}|${r.seed}|${r.repeat}`;
const workerOf = (r) => r.worker ?? PRIMARY?.name ?? 'primary';
function merge(b) {
    const B = S.batches[b], union = new Map();
    for (const l of readLines(localRes(b))) union.set(lineId(l), l);
    const perWorker = {};
    const order = [...new Set([...(B.workers ?? []), ...(PRIMARY ? [PRIMARY.name] : [])])].sort((x, y) => (x === PRIMARY?.name) - (y === PRIMARY?.name)); // the primary last: its copy has the others' lines too
    for (const wn of order) {
        const w = CFG.workers.find(x => x.name === wn); if (!w) continue;
        const local = path.join(STATE_DIR, 'pull', wn, `${b}.jsonl`);
        if (w !== PRIMARY && !(B.workers ?? []).includes(wn)) continue;
        if (!rsyncFrom(w, `${resDir(w, b)}/trials.jsonl`, local)) continue;
        const ls = readLines(local); perWorker[wn] = ls;
        for (const l of ls) if (!union.has(lineId(l))) union.set(lineId(l), { ...l, worker: l.worker ?? wn });
    }
    const all = [...union.values()];
    S.counts ??= {}; S.counts[b] = all.filter(l => screenSeeds.has(l.seed) || mediumSeeds.has(l.seed) || fullSeeds.has(l.seed)).length;
    mkdirSync(path.dirname(localRes(b)), { recursive: true });
    writeFileSync(localRes(b), all.map(l => JSON.stringify(l)).join('\n') + (all.length ? '\n' : ''));
    if (PRIMARY && all.length) { // the dashboard reads the primary's copy: add what it lacks, one write a line
        const have = new Set((perWorker[PRIMARY.name] ?? []).map(lineId));
        const add = all.filter(l => !have.has(lineId(l)));
        if (add.length) {
            sh(PRIMARY, `mkdir -p ${resDir(PRIMARY, b)} && while IFS= read -r l; do printf '%s\\n' "$l" >> ${resDir(PRIMARY, b)}/trials.jsonl; done`, { input: add.map(l => JSON.stringify(l)).join('\n') + '\n', timeout: 300000 });
        }
        primaryMeta(b);
    }
    return all;
}
function primaryMeta(b, extra = {}) {
    const B = S.batches[b];
    let meta = {};
    try { meta = JSON.parse(sh(PRIMARY, `cat ${resDir(PRIMARY, b)}/meta.json 2>/dev/null || echo '{}'`)); } catch {}
    if (!meta.batch) for (const wn of B.workers ?? []) { // ran elsewhere first: that worker's meta.json
        const w = CFG.workers.find(x => x.name === wn);
        try { const m = JSON.parse(sh(w, `cat ${resDir(w, b)}/meta.json 2>/dev/null || echo '{}'`)); if (m.batch) { meta = m; break; } } catch {}
    }
    if (!meta.batch) return;
    const full = B.stages.full && B.stages.full.chunks.some(c => c.state !== 'queued' || c.round > 0);
    const medium = B.stages.medium && B.stages.medium.chunks.some(c => c.state !== 'queued' || c.round > 0);
    // meta.stage stays screen | full (the dashboard's words); a medium shows in loop.stage / loop.medium and the plan size
    const want = { ...meta, stage: meta.stage === 'full' || full ? 'full' : 'screen', loop: { parent: B.parent, status: B.status, diff: B.diff_text, stage: full ? 'full' : medium ? 'medium' : 'screen', screen: B.screen ?? null, medium: B.medium ?? null, full: B.full ?? null },
        plan_size: full ? FULL_IDS.length * FULL_REPEATS : SCREEN_IDS.length + (medium ? MEDIUM_IDS.length : 0), repeats: full ? FULL_REPEATS : 1, workers: (B.workers ?? []).map(wn => `${wn}:${CFG.workers.find(x => x.name === wn)?.arenas}`).join(','),
        seed_set: full ? FULL_SEED_SET : SCREEN_SEED_SET, ...(TEST ? { kind: 'test' } : {}), ...extra };
    if (JSON.stringify(want) === JSON.stringify(meta)) return;
    sh(PRIMARY, `mkdir -p ${resDir(PRIMARY, b)} && cat > ${resDir(PRIMARY, b)}/meta.json`, { input: JSON.stringify(want, null, 1) });
}
const screenSeeds = new Set(SCREEN_IDS.map(id => seedOf(SCREEN_SEED_SET, id, 0)));
const mediumSeeds = new Set(MEDIUM_IDS.map(id => seedOf(MEDIUM_SEED_SET, id, 0)));
const examSeeds = new Set(EXAM_IDS.flatMap(id => [...Array(EXAM_REPEATS).keys()].map(r => seedOf(EXAM_SEED_SET, id, r))));
const seedsOf = (stage) => ({ screen: screenSeeds, medium: mediumSeeds, full: fullSeeds, exam: examSeeds })[stage];
const fullSeeds = new Set(FULL_IDS.flatMap(id => [...Array(FULL_REPEATS).keys()].map(r => seedOf(FULL_SEED_SET, id, r))));
const T975 = (df) => df >= 120 ? 1.98 : df >= 60 ? 2.0 : df >= 30 ? 2.04 : df >= 20 ? 2.09 : df >= 10 ? 2.23 : df >= 5 ? 2.57 : df >= 2 ? 4.3 : 12.7; // as score.js
// Seed for seed AND machine for machine: a candidate's fight counts only against the incumbent's same fight (trial,
// seed, repeat) on the same worker. Machines score differently on the same fights (2026-12-22: fighen-vm, fighen-mac
// and mbp14 0.03-0.09 under mbp-boss), so comparing across them leans against whatever ran on the slower ones.
// A batch's lines are its own plus its extras' (the same settings re-run on another worker: makeExtra).
const srcOf = (b) => [b, ...(S.batches[b]?.extras ?? [])];
const linesOf = (b) => srcOf(b).flatMap(x => readLines(localRes(x)));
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
// Fulls run only on the "fulls" workers (workers.json; mbp-boss), so every full pairs with the reference's and the
// incumbent's fights on that same machine; a full that ran partly elsewhere (before 2026-12-22) gets those trials again
// there. The incumbent's screen is run on every worker, so a candidate's screen fight on any machine has its match.
const FULL_W = CFG.workers.filter(w => w.fulls && !w.disabled).map(w => w.name);
const fullOK = (w) => !FULL_W.length || FULL_W.includes(w.name);
function makeExtra(owner, stage, wn, ids) {
    const O = S.batches[owner]; O.extras ??= [];
    const xid = `${owner}-x${O.extras.length + 1}`;
    writeBatch(xid, O.settings, owner, `extra: ${owner}'s settings, its ${stage} fights on ${wn} (machine-matched comparisons)`, { how: 'extra', extra_of: owner, only: wn });
    S.batches[xid] = { id: xid, extra_of: owner, only: wn, xstage: stage, parent: owner, settings: O.settings, diff: [], diff_text: `extra: ${owner} ${stage} on ${wn}`,
        how: 'extra', status: 'extra-running', created: now(), stages: { [stage]: { chunks: chunksOf(ids, argv[`${stage}-chunk`]) } } };
    O.extras.push(xid);
    ledger({ event: 'extra', batch: xid, of: owner, stage, worker: wn, trials: ids.length });
    log(`${xid}: ${owner}'s ${stage} on ${wn} (${ids.length} trials)`);
}
// true when the owner has every expected fight of the stage on each of the workers; else starts (at most 2) extras
function covered(owner, stage, workers) {
    const O = S.batches[owner]; if (!O?.settings) return true;
    O.gaveup ??= {};
    let ok = true; const lines = linesOf(owner), exp = expectedKeys(stage);
    for (const wn of workers) {
        if (O.gaveup[`${stage}|${wn}`]) continue;
        const mine = (O.extras ?? []).map(x => S.batches[x]).filter(x => x && x.only === wn && x.xstage === stage);
        if (mine.some(x => x.status === 'extra-running')) { ok = false; continue; }
        const have = new Set(lines.filter(l => workerOf(l) === wn).map(lineKey));
        const miss = [...new Set(exp.filter(k => !have.has(k)).map(k => k.split('|').slice(0, 5).join('|')))];
        if (!miss.length) continue;
        if (mine.length >= 2) { O.gaveup[`${stage}|${wn}`] = true; log(`${owner}: ${miss.length} ${stage} trials still missing on ${wn} after 2 extras: compared without them`); continue; }
        makeExtra(owner, stage, wn, miss); ok = false;
    }
    return ok;
}
// the incumbent's medium is its screen batch's (loop-0000 for the reference; a new incumbent's own batch)
const incOf = (stage) => stage === 'full' ? S.incumbent.full_batch : S.incumbent.screen_batch;
const incPending = (stage, workers) => (S.batches[incOf(stage)]?.extras ?? []).some(x => S.batches[x]?.status === 'extra-running' && (S.batches[x].xstage ?? stage) === stage && (!workers || workers.includes(S.batches[x].only)));
function scoreJs(b, vs) { // score.js's own view, for the ledger (it reads every line of the batch: screen + full)
    const r = spawnSync(process.execPath, [path.join(here, 'score.js'), '--batch', b, '--vs', vs, '--json'], { encoding: 'utf8', timeout: 120000 });
    try { const j = JSON.parse(r.stdout); return { score: j.score, vs_score: j.vs_score, paired: j.paired, mean_diff: j.mean_diff, ci95: j.ci95 }; } catch { return null; }
}

// ---------------- the held-out exam (lab manager only; LAB.md) ----------------
// When a batch becomes the incumbent (and once for the incumbent the loop starts with), the new incumbent and the one
// before it (when it lacks exam fights) run the exam: the whole suite x suite.json exam.repeats on the exam seed set,
// on the fulls worker only (mbp-boss), as exam jobs: batch "<prefix>-exam-<owner>-<k>" with the owner's settings, its
// own chunks (bulk.js --exam), handed out like extras (--exam-order first: right after the worker's own extras;
// after-fulls: after its full chunks). Their lines go to results/<job>/exam.jsonl, never trials.jsonl: nothing that
// judges a batch (paired() over trials.jsonl, evaluate) reads them. Both done -> {event: 'exam-done', batch, vs, n,
// mean, ci, wmean} in events.jsonl + the ledger (machine-matched paired, as paired(); vs null: the batch's own scores,
// absolute: true). lab.js shows it only in health (the lab manager's), never to the Tester.
const EXAM_W = () => FULL_W[0] ?? PRIMARY?.name;
const examJobs = (owner) => Object.values(S.batches).filter(x => x.exam_of === owner);
const examLinesOf = (owner) => [owner, ...examJobs(owner).map(x => x.id)].flatMap(x => readLines(examRes(x)));
const examMissing = (owner) => { const have = new Set(examLinesOf(owner).filter(l => examSeeds.has(l.seed)).map(lineKey)); return [...new Set(expectedKeys('exam').filter(k => !have.has(k)).map(k => k.split('|').slice(0, 5).join('|')))]; };
function queueExam(owner) {
    const jobs = examJobs(owner);
    if (jobs.some(x => x.status === 'exam-running')) return;
    const miss = examMissing(owner);
    if (miss.length <= EXAM_IDS.length * 0.2) return; // it has its exam (80% or more)
    if (jobs.length >= 2) { log(`${owner}: exam still ${miss.length} trials short after 2 jobs: reported with what it has`); return; }
    const settings = owner === S.incumbent.id ? S.incumbent.settings : S.batches[owner]?.settings ?? (owner === REF ? refDoc.settings : null);
    const wn = EXAM_W();
    if (!settings || !wn) { log(`${owner}: no exam (${!settings ? 'no settings' : 'no fulls worker'})`); return; }
    const xid = `${PREFIX}-exam-${owner}-${jobs.length + 1}`;
    writeBatch(xid, settings, owner, `exam: ${owner}'s settings on the held-out exam seeds (${EXAM_SEED_SET}) on ${wn}; never used to keep or revert`, { how: 'exam', exam_of: owner, only: wn });
    S.batches[xid] = { id: xid, exam_of: owner, extra_of: owner, only: wn, xstage: 'exam', parent: owner, settings, diff: [], diff_text: `exam: ${owner} on ${wn}`,
        how: 'exam', status: 'exam-running', created: now(), stages: { exam: { chunks: chunksOf(miss, argv['exam-chunk']) } } };
    ledger({ event: 'exam-queued', batch: xid, of: owner, worker: wn, trials: miss.length });
    log(`${xid}: ${owner}'s exam on ${wn} (${miss.length} trials x ${EXAM_REPEATS})`);
}
function examPair(batch, vs) {
    S.exam ??= { pairs: [] };
    S.exam.pairs.push({ batch, vs: vs ?? null, queued: now() });
    ledger({ event: 'exam-pair', batch, vs: vs ?? null });
    queueExam(batch); if (vs) queueExam(vs);
}
function examsDone() {
    for (const p of S.exam?.pairs ?? []) {
        if (p.done) continue;
        const owners = [p.batch, p.vs].filter(Boolean);
        if (owners.some(o => examJobs(o).some(x => x.status === 'exam-running'))) continue;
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
        ledger({ event: 'exam-done', batch: p.batch, vs: p.vs, ...r }); event({ event: 'exam-done', batch: p.batch, vs: p.vs, ...r });
        log(`exam ${p.batch}${p.vs ? ` vs ${p.vs}` : ''}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n})${r.absolute ? ' (its own scores)' : ''}`);
    }
}
// an exam job's lines: pulled from its worker's exam.jsonl, stamped with the worker, kept in results/<job>/exam.jsonl
function mergeExam(b) {
    const B = S.batches[b], w = CFG.workers.find(x => x.name === B.only);
    const union = new Map(readLines(examRes(b)).map(l => [lineId(l), l]));
    const local = path.join(STATE_DIR, 'pull', B.only, `${b}.exam.jsonl`);
    if (w && rsyncFrom(w, `${resDir(w, b)}/exam.jsonl`, local)) for (const l of readLines(local)) if (!union.has(lineId(l))) union.set(lineId(l), { ...l, worker: l.worker ?? B.only });
    const all = [...union.values()];
    mkdirSync(path.dirname(examRes(b)), { recursive: true });
    writeFileSync(examRes(b), all.map(l => JSON.stringify(l)).join('\n') + (all.length ? '\n' : ''));
    S.counts ??= {}; S.counts[b] = all.filter(l => examSeeds.has(l.seed)).length; // progress (the stall check)
}

// stage bookkeeping: every chunk done -> missing fights go round again (twice at most) -> evaluate
function expectedKeys(stage) {
    if (stage === 'screen') return SCREEN_IDS.map(id => `${id}|${seedOf(SCREEN_SEED_SET, id, 0)}|0`);
    if (stage === 'medium') return MEDIUM_IDS.map(id => `${id}|${seedOf(MEDIUM_SEED_SET, id, 0)}|0`);
    if (stage === 'exam') return EXAM_IDS.flatMap(id => [...Array(EXAM_REPEATS).keys()].map(r => `${id}|${seedOf(EXAM_SEED_SET, id, r)}|${r}`));
    return FULL_IDS.flatMap(id => [...Array(FULL_REPEATS).keys()].map(r => `${id}|${seedOf(FULL_SEED_SET, id, r)}|${r}`));
}
// the exam's lines live in exam.jsonl, never in trials.jsonl (nothing that judges a batch reads them)
const examRes = (b) => path.join(here, 'results', b, 'exam.jsonl');
const fileOf = (b, stage) => stage === 'exam' ? examRes(b) : localRes(b);
function stageComplete(b, stage) {
    const B = S.batches[b], st = B.stages[stage];
    if (st.chunks.some(c => c.state !== 'done')) return false;
    const have = new Set(readLines(fileOf(b, stage)).map(lineKey));
    const missing = expectedKeys(stage).filter(k => !have.has(k));
    if (missing.length) {
        const missIds = new Set(missing.map(k => k.split('|').slice(0, 5).join('|')));
        const again = st.chunks.filter(c => c.ids.some(id => missIds.has(id)) && c.round < 2);
        if (again.length) { for (const c of again) { c.state = 'queued'; c.round++; } log(`${b} ${stage}: ${missing.length} fights missing, ${again.length} chunks again`); return false; }
    }
    st.missing = missing.length;
    if (stage === 'full' && FULL_W.length && !covered(b, 'full', FULL_W)) return false; // its fights on the fulls machines
    return true;
}
function evaluate(b, stage) {
    const B = S.batches[b], inc = S.incumbent;
    const have = readLines(localRes(b)).filter(l => seedsOf(stage).has(l.seed)).length;
    const expected = expectedKeys(stage).length;
    if (have < expected * 0.5) { B.status = 'error'; S.bad_stages = (S.bad_stages ?? 0) + 1; ledger({ event: `${stage}-failed`, batch: b, fights: have, expected }); log(`${b} ${stage}: only ${have}/${expected} fights: error`); return; }
    S.bad_stages = 0;
    if (stage === 'screen') {
        if (B.baseline) { B.status = 'baseline'; B.screen = paired(b, b, screenSeeds); ledger({ event: 'baseline-screen', batch: b, fights: have, score: B.screen.cand }); log(`${b}: baseline screen done (${have} fights, weighted ${B.screen.cand})`); return; }
        const r = paired(b, inc.screen_batch, screenSeeds);
        B.screen = { ...r, vs: inc.screen_batch, fights: have };
        const pass = r.n >= SCREEN_IDS.length * 0.8 && r.wmean > argv['screen-margin'];
        B.screen.pass = pass;
        S.opt.sigma = Math.min(0.3, Math.max(0.03, S.opt.sigma * (pass ? 1.15 : 0.97)));
        B.status = pass ? 'waiting' : 'rejected';
        ledger({ event: 'screen', batch: b, parent: B.parent, vs: inc.screen_batch, diff: B.diff, ...r, pass });
        log(`${b} screen vs ${inc.screen_batch}: weighted ${r.wmean >= 0 ? '+' : ''}${r.wmean} (${r.cand} vs ${r.inc}, n ${r.n}) -> ${pass ? 'PASS: waits for a medium' : 'rejected'}`);
    } else if (stage === 'medium') {
        const vs = incOf('medium'), r = paired(b, vs, mediumSeeds);
        const m = argv['medium-margin'];
        const pass = r.n >= MEDIUM_IDS.length * 0.8 && r.mean > m && r.wmean > m && r.ci[0] > argv['medium-ci-floor'];
        B.medium = { ...r, vs, fights: have, pass };
        B.status = pass ? 'waiting-full' : 'medium-rejected';
        ledger({ event: 'medium', batch: b, parent: B.parent, vs, diff: B.diff, ...r, pass });
        event({ event: 'medium-done', batch: b, vs, n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, pass, by: B.how, slate: B.slate ?? null });
        log(`${b} medium vs ${vs}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n}) -> ${pass ? 'PASS: waits for a full' : 'rejected'}`);
    } else {
        const r = paired(b, inc.full_batch, fullSeeds);
        const better = r.n >= FULL_IDS.length * 0.8 && r.ci[0] > 0 && r.wmean > 0;
        B.full = { ...r, vs: inc.full_batch, fights: have, score_js: scoreJs(b, inc.full_batch) };
        ledger({ event: 'full', batch: b, parent: B.parent, vs: inc.full_batch, diff: B.diff, ...r, score_js: B.full.score_js, better });
        event({ event: 'full-done', batch: b, vs: inc.full_batch, n: r.n, mean: r.mean, ci: r.ci, wmean: r.wmean, better, by: B.how, slate: B.slate ?? null });
        log(`${b} full vs ${inc.full_batch}: mean ${r.mean} CI [${r.ci.join(', ')}], weighted ${r.wmean} (n ${r.n}) -> ${better ? 'NEW INCUMBENT' : 'not better'}`);
        if (better) {
            ledger({ event: 'incumbent', batch: b, was: inc.id }); event({ event: 'incumbent', batch: b, was: inc.id });
            S.incumbent = { id: b, screen_batch: b, full_batch: b, settings: B.settings, since: now(), was: inc.id };
            B.status = 'incumbent';
            for (const x of Object.values(S.batches)) if (x.status === 'incumbent' && x.id !== b) x.status = 'was-incumbent';
            examPair(b, inc.id); // the lab manager's held-out check of the new best and the one before it
        } else B.status = 'not-better';
    }
    if (PRIMARY) try { primaryMeta(b); } catch (e) { log(`meta ${b}: ${e.message}`); }
}

// ---------------- scheduling ----------------
const inFlight = (st) => Object.values(S.batches).filter(b => st.includes(b.status));
const toMedium = (B) => { B.status = 'medium-queued'; B.stages.medium = { chunks: chunksOf(MEDIUM_IDS, argv['medium-chunk']) }; };
const toFull = (B) => { B.status = 'full-queued'; B.stages.full = { chunks: chunksOf(FULL_IDS, argv['full-chunk']) }; };
function topUp(openScreeners) {
    // promote the best medium-passers to the full stage, at most --max-fulls queued or running at once
    const fulls = inFlight(['full-queued', 'full-running']).length;
    const rank = (B) => B.medium?.wmean ?? B.screen?.wmean ?? -9;
    const waitingFull = inFlight(['waiting-full']).sort((a, b) => rank(b) - rank(a));
    for (const B of waitingFull.slice(0, Math.max(0, argv['max-fulls'] - fulls))) {
        toFull(B);
        ledger({ event: 'full-queued', batch: B.id, screen_wmean: B.screen?.wmean, medium_wmean: B.medium?.wmean ?? null }); log(`${B.id}: to the full stage (medium weighted ${B.medium ? `${B.medium.wmean >= 0 ? '+' : ''}${B.medium.wmean}` : '-'})`);
    }
    // promote the best screen-passers to the medium stage, at most --max-mediums queued or running at once
    const mediums = inFlight(['medium-queued', 'medium-running']).length;
    const waiting = inFlight(['waiting']).sort((a, b) => b.screen.wmean - a.screen.wmean);
    if (!MEDIUM_IDS.length) for (const B of waiting) { B.status = 'waiting-full'; log(`${B.id}: no medium list: waits for a full`); }
    else for (const B of waiting.slice(0, Math.max(0, argv['max-mediums'] - mediums))) {
        toMedium(B);
        ledger({ event: 'medium-queued', batch: B.id, screen_wmean: B.screen.wmean }); log(`${B.id}: to the medium stage (screen +${B.screen.wmean})`);
    }
    // new candidates around the incumbent, enough to keep every free screen worker busy (not while passers pile up)
    if (TEST && S.next > (argv.candidates ?? 1)) return;
    if (inFlight(['waiting', 'waiting-full']).length >= argv['max-waiting']) return;
    const want = Math.max(1, openScreeners);
    while (inFlight(['screen-queued', 'screening']).filter(b => !b.baseline).length < want && !(TEST && S.next > (argv.candidates ?? 1))) {
        const { settings, how } = propose(S.incumbent.settings);
        newBatch(nextId(), settings, S.incumbent.id, how, { filler: true });
    }
}
function nextChunk(w) {
    const screens = [], mediums = [], fulls = [], extras = [], exams = [];
    for (const B of Object.values(S.batches)) {
        if (B.exam_of) { if (B.status === 'exam-running' && B.only === w.name) for (const c of B.stages.exam.chunks) if (c.state === 'queued') exams.push([B.id, 'exam', c]); continue; }
        if (B.extra_of) { if (B.status === 'extra-running' && B.only === w.name) for (const [stage, st] of Object.entries(B.stages)) for (const c of st.chunks) if (c.state === 'queued') extras.push([B.id, stage, c]); continue; }
        if (['screen-queued', 'screening'].includes(B.status)) for (const c of B.stages.screen.chunks) if (c.state === 'queued') screens.push([B.id, 'screen', c]);
        if (['medium-queued', 'medium-running'].includes(B.status)) for (const c of B.stages.medium.chunks) if (c.state === 'queued') mediums.push([B.id, 'medium', c]);
        if (['full-queued', 'full-running'].includes(B.status)) for (const c of B.stages.full.chunks) if (c.state === 'queued') fulls.push([B.id, 'full', c]);
    }
    screens.sort((a, b) => (S.batches[b[0]].baseline ? 1 : 0) - (S.batches[a[0]].baseline ? 1 : 0)); // the baseline first
    if (extras.length) return extras[0]; // a worker's own extras first: comparisons wait on them
    if (exams.length && argv['exam-order'] !== 'after-fulls') return exams[0]; // (extras-like; only on its own worker)
    if (!fullOK(w)) fulls.length = 0;
    if (screens.length && S.batches[screens[0][0]].baseline) return screens[0];
    // the fulls worker: fulls, then mediums, then screens; the others: mediums (worth more than a new screen), screens
    const order = w.prefer === 'full' ? [fulls, exams, mediums, screens] : [mediums, screens, fulls, exams];
    for (const q of order) if (q.length) return q[0];
    return null;
}


// ---------------- lab (LAB.md): the Tester's slates, slate/full events, new code between chunks ----------------
// A slate: results/loop/slates/pending/<id>.json, written by lab.js start-test (validated there and again here):
// {note, setups: [{changes: {"a.b.c": value}, base: "incumbent" | batch id, why}], mediums: [batch ids], fulls: [batch ids], cancel: [ids]}
// mediums: screened setups to the medium stage (any screen result); fulls: to the full run, skipping the medium
function takeSlates() {
    const dir = path.join(SLATES, 'pending'); if (!existsSync(dir)) return;
    for (const f of readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
        const file = path.join(dir, f), id = f.replace(/\.json$/, '');
        let sl; try { sl = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { log(`slate ${id}: not JSON yet (${e.message})`); continue; }
        S.slates ??= {};
        const made = [], problems = [];
        for (const [i, su] of (sl.setups ?? []).entries()) {
            try {
                const baseId = !su.base || su.base === 'incumbent' ? S.incumbent.id : su.base;
                const base = baseId === S.incumbent.id ? S.incumbent.settings : S.batches[baseId]?.settings;
                if (!base) throw new Error(`base ${baseId} unknown`);
                const st = JSON.parse(JSON.stringify(base));
                for (const [p, v] of Object.entries(su.changes ?? {})) set(st, p.split('.'), v);
                fix(st);
                const sig = JSON.stringify(st);
                if (!diffOf(base, st).length && !Object.keys(su.changes ?? {}).length) throw new Error('no change');
                const bid = nextId();
                newBatch(bid, st, baseId, 'tester', { slate: id, why: su.why ?? '' });
                if (!S.seen.includes(sig)) S.seen.push(sig);
                made.push(bid);
            } catch (e) { problems.push(`setup ${i + 1}: ${e.message}`); }
        }
        const mediums = [];
        for (const b of sl.mediums ?? []) {
            const B = S.batches[b];
            if (!B || B.extra_of || !B.screen || B.medium || B.full || !['waiting', 'rejected', 'cancelled'].includes(B.status)) { problems.push(`medium ${b}: not a screened candidate without a medium or full`); continue; }
            if (!MEDIUM_IDS.length) { problems.push(`medium ${b}: no medium list`); continue; }
            toMedium(B); B.medium_by = 'tester'; mediums.push(b);
            ledger({ event: 'medium-queued', batch: b, by: 'tester', slate: id }); log(`${b}: to the medium stage (tester, ${id})`);
        }
        for (const b of sl.fulls ?? []) {
            const B = S.batches[b];
            if (!B || B.extra_of || !B.screen || ['full-queued', 'full-running', 'incumbent'].includes(B.status)) { problems.push(`full ${b}: not a screened candidate`); continue; }
            // (a medium under way stops: its chunks are not handed out any more; what ran is kept)
            toFull(B); B.full_by = 'tester';
            ledger({ event: 'full-queued', batch: b, by: 'tester', slate: id }); log(`${b}: to the full stage (tester, ${id})`);
        }
        for (const b of sl.cancel ?? []) {
            const B = S.batches[b];
            // a queued screen, a screen-passer waiting for its medium or full, a medium, or a full run (its running chunk
            // ends; what ran is kept, with the paired result so far in the ledger); its extras stop too
            if (B && !B.extra_of && ['screen-queued', 'waiting', 'medium-queued', 'medium-running', 'waiting-full', 'full-queued', 'full-running'].includes(B.status)) {
                const was = B.status, partial = was === 'full-running' ? paired(b, S.incumbent.full_batch, fullSeeds) : was === 'medium-running' ? paired(b, incOf('medium'), mediumSeeds) : null;
                B.status = 'cancelled'; B.cancelled = { at: now(), was, slate: id, ...(partial ? { partial: { n: partial.n, mean: partial.mean, ci: partial.ci, wmean: partial.wmean } } : {}) };
                for (const x of B.extras ?? []) if (S.batches[x]?.status === 'extra-running') S.batches[x].status = 'extra-cancelled';
                ledger({ event: 'cancelled', batch: b, slate: id, was, ...(partial ? { partial: B.cancelled.partial } : {}) });
            } else problems.push(`cancel ${b}: not queued, waiting, in a medium or in a full run`);
        }
        S.slates[id] = { at: now(), note: sl.note ?? '', batches: made, mediums, fulls: sl.fulls ?? [], problems, done: !made.length };
        mkdirSync(path.join(SLATES, 'accepted'), { recursive: true });
        renameSync(file, path.join(SLATES, 'accepted', f));
        ledger({ event: 'slate', slate: id, batches: made, mediums, fulls: sl.fulls ?? [], problems });
        event({ event: 'slate-accepted', slate: id, batches: made, mediums, fulls: sl.fulls ?? [], problems });
        log(`slate ${id}: ${made.length} setups queued${problems.length ? `, ${problems.length} problems` : ''}`);
        // a slate with no setups (only cancels, mediums or fulls) wakes no one: nothing new was learned
    }
}
function slatesDone() {
    for (const [id, sl] of Object.entries(S.slates ?? {})) {
        if (sl.done) continue;
        const Bs = sl.batches.map(b => S.batches[b]).filter(Boolean);
        if (Bs.some(B => ['screen-queued', 'screening'].includes(B.status))) continue;
        sl.done = now();
        const results = Bs.map(B => ({ batch: B.id, status: B.status, why: B.why, diff: B.diff_text, screen: B.screen ? { wmean: B.screen.wmean, n: B.screen.n, ci: B.screen.ci } : null }));
        event({ event: 'slate-done', slate: id, passed: Bs.filter(B => B.screen?.pass ?? !['rejected', 'error', 'cancelled'].includes(B.status)).length, results });
        log(`slate ${id} done: ${results.filter(r => r.status !== 'rejected').length}/${results.length} passed`);
    }
}
// New code on origin/combat-climb (a merged piece): stop handing out chunks, let the running ones finish, fast-forward
// this checkout and exit 75; arena-loop.sh starts the loop again on the new commit (state resumes).
let lastFetch = 0;
function reloadCheck() {
    if (TEST) return false;
    if (!S.reload_to && Date.now() - lastFetch > 5 * 60000) {
        lastFetch = Date.now();
        try {
            git('fetch', '-q', 'origin', 'combat-climb');
            const remote = git('rev-parse', 'origin/combat-climb');
            if (remote !== COMMIT && git('merge-base', '--is-ancestor', COMMIT, remote) === '') { S.reload_to = remote; log(`new code on origin/combat-climb (${remote.slice(0, 7)}): finishing the running chunks, then reloading`); }
        } catch (e) { if (!/is-ancestor/.test(String(e))) log(`reload check: ${String(e.message).split('\n')[0]}`); }
    }
    if (!S.reload_to) return false;
    if (running.size) return true; // no new chunks meanwhile
    try {
        if (git('status', '--porcelain', '--untracked-files=no')) throw new Error('the checkout has local changes');
        git('merge', '-q', '--ff-only', S.reload_to);
    } catch (e) { log(`reload failed (${e.message.split('\n')[0]}): carrying on with ${COMMIT.slice(0, 7)}`); delete S.reload_to; lastFetch = Date.now() + 55 * 60000; return false; }
    event({ event: 'reload', from: COMMIT, to: S.reload_to }); ledger({ event: 'reload', from: COMMIT, to: S.reload_to });
    log(`reloading on ${S.reload_to.slice(0, 7)}`); delete S.reload_to; save();
    for (const w of WORKERS) if (reach(w)) stopWorker(w, 'reload');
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
// apply only while no chunk of ours runs there (a running chunk finishes as it was started; then its arenas are
// cleaned and the next chunk starts with the new settings). Added / enabled workers get the code before their first
// chunk; disabled / removed ones are cleaned and dropped once their chunk is done. The primary stays as started.
// A workers.json that does not parse is ignored (logged) until it does.
const RUNTIME_KEYS = ['server_up', 'idle_since', 'fails', 'cooldown_until', 'pending_push', 'host_seen'];
let workersStamp = (() => { try { return statSync(WORKERS_FILE).mtimeMs; } catch { return 0; } })();
let workersPending = null; // the parsed new workers.json, until every change in it is applied
function reloadWorkers(live) {
    let m = 0; try { m = statSync(WORKERS_FILE).mtimeMs; } catch { return; }
    if (m !== workersStamp) {
        workersStamp = m;
        try {
            const doc = JSON.parse(readFileSync(WORKERS_FILE, 'utf8'));
            if (!Array.isArray(doc.workers) || doc.workers.some(w => !w?.name || !w.ssh || !w.dir)) throw new Error('workers[] needs name, ssh, dir');
            workersPending = doc; log('workers.json changed: applying each worker\'s change between its chunks');
        } catch (e) { log(`workers.json changed but not usable (${e.message}): keeping the workers as they are`); return; }
    }
    if (!workersPending) return;
    let left = 0;
    const names = new Set([...workersPending.workers.map(w => w.name), ...live.map(w => w.name)]);
    for (const name of names) {
        const nw = workersPending.workers.find(w => w.name === name), i = live.findIndex(w => w.name === name), old = live[i];
        if (old && PRIMARY && name === PRIMARY.name) continue; // the primary is kept as the loop started
        const strip = (w) => { const o = { ...w }; for (const k of RUNTIME_KEYS) delete o[k]; return JSON.stringify(o); };
        const want = nw && wanted(nw);
        if (old && want && strip(old) === strip(nw)) continue; // unchanged
        if (!old && !want) continue;
        if (old && running.has(name)) { left++; continue; } // after its chunk
        if (old && old.server_up) { stopWorker(old, 'workers.json changed'); old.server_up = false; }
        const k = CFG.workers.findIndex(w => w.name === name);
        if (nw) { if (k >= 0) CFG.workers[k] = nw; else CFG.workers.push(nw); } // merge() / primaryMeta() look workers up here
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
    if (!left) workersPending = null;
}

// ---------------- main ----------------
if (existsSync(STOP_FILE)) { log(`stop file ${STOP_FILE} present: not starting (remove it to start)`); process.exit(0); }
if ((Date.now() - Date.parse(S.started)) / 3600000 > argv['max-hours']) { log(`past ${argv['max-hours']} h since ${S.started}: not starting`); process.exit(0); }
delete S.stopped;
// a clean slate: whatever ran before (a crash, a reboot) goes back to the queue
for (const B of Object.values(S.batches)) for (const st of Object.values(B.stages)) for (const c of st.chunks) if (c.state === 'running') c.state = 'queued';
// (lab) the exam, once, for the incumbent this state has when it first runs this code (vs the incumbent before it,
// from the ledger; the reference has none before it)
if (!(S.exam?.pairs ?? []).some(p => p.batch === S.incumbent.id)) {
    const was = S.incumbent.was ?? (S.incumbent.id === REF ? null : readLines(LEDGER).filter(e => e.event === 'incumbent' && e.batch === S.incumbent.id).at(-1)?.was ?? null);
    examPair(S.incumbent.id, was);
}
const live = [];
for (const w of WORKERS) {
    if (!reach(w)) { log(`${w.name}: unreachable now (tried again each poll)`); live.push(w); w.pending_push = true; continue; }
    try { pushCode(w); stopWorker(w, 'start of the loop'); live.push(w); log(`${w.name}: code ${COMMIT.slice(0, 7)}, harness ${HH} ok`); }
    catch (e) { log(`${w.name}: not used: ${e.message.split('\n')[0]}`); }
}
if (!live.length) { log('no worker usable'); process.exit(1); }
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
            if (up && w.pending_push) { try { pushCode(w); w.pending_push = false; stopWorker(w, 'first contact'); } catch (e) { g.open = false; g.why = 'push failed'; } }
            if (cur) {
                const alive = up && (() => { try { return bulkAlive(w); } catch { return null; } })();
                const trip = up ? tripOf(w) : null;
                const c = S.batches[cur.batch].stages[cur.stage].chunks[cur.n];
                if (trip && Date.parse(trip.at) >= cur.started - 5000) {
                    log(`${w.name}: its guard stopped the arenas: ${trip.reason}`); ledger({ event: 'guard', worker: w.name, reason: trip.reason });
                    if (w.guard?.latch && /memory|swap/.test(trip.reason)) { const k = `${w.name}|${nightKey()}`; S.nights[k] = { ...(S.nights[k] ?? {}), tripped: trip.reason }; }
                    c.state = 'queued'; running.delete(w.name);
                } else if (!up || !g.open) {
                    if (up) stopWorker(w, g.why); c.state = 'queued'; running.delete(w.name);
                    log(`${w.name}: ${cur.batch} ${cur.stage} chunk ${cur.n} handed back (${g.why})`);
                } else if (alive === false) {
                    c.state = 'done'; running.delete(w.name); w.fails = 0;
                    log(`${w.name}: ${cur.batch} ${cur.stage} chunk ${cur.n} finished (${Math.round((Date.now() - cur.started) / 60000)} min)`);
                }
            }
        }
        // merge what ran, then finish stages
        const active = new Set([...running.values()].map(r => r.batch));
        for (const B of Object.values(S.batches)) for (const [stage, st] of Object.entries(B.stages)) if (st.chunks.some(c => c.state === 'done' && !c.merged)) { active.add(B.id); }
        let total = 0;
        for (const b of active) {
            if (S.batches[b].exam_of) mergeExam(b); else merge(b);
            for (const st of Object.values(S.batches[b].stages)) for (const c of st.chunks) if (c.state === 'done') c.merged = true;
        }
        // the incumbent's screen on every worker, its full on the fulls workers (extras for what is missing)
        { const I = S.batches[S.incumbent.screen_batch]; if (I && !['screen-queued', 'screening'].includes(I.status)) covered(I.id, 'screen', live.map(w => w.name)); }
        if (FULL_W.length) covered(S.incumbent.full_batch, 'full', FULL_W);
        // its medium on every worker too, while a medium is wanted (waiting, queued or running)
        { const I = S.batches[S.incumbent.screen_batch]; if (I && MEDIUM_IDS.length && !['screen-queued', 'screening'].includes(I.status) && inFlight(['waiting', 'medium-queued', 'medium-running']).length) covered(I.id, 'medium', live.map(w => w.name)); }
        for (const B of Object.values(S.batches)) {
            const incScreen = S.batches[S.incumbent.screen_batch];
            const baselineReady = !incScreen || incScreen.id === B.id || !['screen-queued', 'screening'].includes(incScreen.status);
            if (B.exam_of) { if (B.status === 'exam-running' && B.stages.exam.chunks.every(c => c.state === 'done' && c.merged) && stageComplete(B.id, 'exam')) { B.status = 'exam-done'; ledger({ event: 'exam-job-done', batch: B.id, of: B.exam_of, fights: S.counts?.[B.id] ?? 0 }); log(`${B.id}: done`); } continue; }
            if (B.extra_of) { if (B.status === 'extra-running' && Object.values(B.stages).every(st => st.chunks.every(c => c.state === 'done' && c.merged))) { B.status = 'extra-done'; ledger({ event: 'extra-done', batch: B.id }); log(`${B.id}: done`); } continue; }
            if (B.status === 'screening' && baselineReady && !incPending('screen', B.workers) && stageComplete(B.id, 'screen')) evaluate(B.id, 'screen');
            if (B.status === 'medium-running' && baselineReady && !incPending('medium', B.workers) && stageComplete(B.id, 'medium')) evaluate(B.id, 'medium');
            if (B.status === 'full-running' && !incPending('full') && stageComplete(B.id, 'full')) evaluate(B.id, 'full');
        }
        examsDone();
        // progress: fights merged over all batches the loop has run
        total = Object.values(S.counts ?? {}).reduce((a, b) => a + b, 0);
        if (lastTotal === null || total > lastTotal) { if (lastTotal !== null) S.last_progress = Date.now(); lastTotal = total; }
        hist.push([Date.now(), total]); while (hist.length && hist[0][0] < Date.now() - 3600000) hist.shift();
        const wantWork = Object.values(S.batches).some(B => ['screen-queued', 'screening', 'waiting', 'medium-queued', 'medium-running', 'waiting-full', 'full-queued', 'full-running', 'extra-running', 'exam-running'].includes(B.status));
        if (!running.size && !wantWork) S.last_progress = Date.now();
        if (Date.now() - S.last_progress > argv['stall-minutes'] * 60000) finish(`no new fight in ${argv['stall-minutes']} min`);
        if ((S.bad_stages ?? 0) >= 3) finish('3 stages in a row failed');
        // new work, then hand it out
        takeSlates(); slatesDone();
        const holding = reloadCheck(); // new code waiting: no new chunks until the running ones end
        const free = holding ? [] : live.filter(w => !running.has(w.name) && gates[w.name]?.open);
        topUp(free.filter(w => w.prefer !== 'full').length + (inFlight(['full-queued', 'full-running']).length ? 0 : free.filter(w => w.prefer === 'full').length));
        for (const w of free) {
            if (w.cooldown_until && Date.now() < w.cooldown_until) continue;
            const nx = nextChunk(w);
            if (!nx) { if (w.server_up && Date.now() - (w.idle_since ??= Date.now()) > 10 * 60000) { stopWorker(w, 'nothing to run'); w.server_up = false; } continue; }
            const [b, stage, c] = nx;
            try { ensureCode(w); startChunk(w, b, stage, c); w.server_up = true; w.idle_since = null; w.fails = 0; S.start_fails = 0; }
            catch (e) {
                c.state = 'queued'; w.fails = (w.fails ?? 0) + 1; S.start_fails = (S.start_fails ?? 0) + 1;
                log(`${w.name}: start failed (${w.fails}): ${e.message.split('\n')[0]}`); stopWorker(w, 'start failed');
                if (w.fails >= 3) { w.cooldown_until = Date.now() + 15 * 60000; log(`${w.name}: 3 failed starts: resting 15 min`); }
                if (S.start_fails >= 9) finish('9 failed chunk starts in a row');
            }
        }
        // workers whose gate closed with no chunk: make sure nothing of ours runs there (once)
        for (const w of live) if (!running.has(w.name) && gates[w.name] && !gates[w.name].open && gates[w.name].why !== 'unreachable' && w.server_up) { stopWorker(w, gates[w.name].why); w.server_up = false; }
        const rate = hist.length > 1 && hist.at(-1)[0] - hist[0][0] > 300000 ? Math.round((hist.at(-1)[1] - hist[0][1]) / ((hist.at(-1)[0] - hist[0][0]) / 3600000)) : null;
        S.rate_last_hour = rate; S.errors = 0; S.rng = rngState; save();
        const q = (st) => Object.values(S.batches).reduce((n, B) => n + (B.stages[st]?.chunks.filter(c => c.state === 'queued').length ?? 0), 0);
        log(`${total} loop fights${rate !== null ? `, ${rate}/h last hour` : ''}; running ${[...running].map(([k, v]) => `${k}:${v.batch}/${v.stage}#${v.n}`).join(' ') || '-'}; queued chunks screen ${q('screen')} medium ${q('medium')} full ${q('full')}${q('exam') ? ` exam ${q('exam')}` : ''}; ` +
            `closed ${Object.entries(gates).filter(([, g]) => !g.open).map(([k, g]) => `${k} (${g.why})`).join(', ') || '-'}; incumbent ${S.incumbent.id}`);
        if (TEST && !wantWork && !running.size) finish('test done');
    } catch (e) {
        S.errors = (S.errors ?? 0) + 1; log(`tick error ${S.errors}: ${e.stack || e}`); save();
        if (S.errors >= 5) finish('5 errors in a row', 1);
    }
    await new Promise(r => setTimeout(r, argv.poll * 1000));
}
