#!/usr/bin/env node
// (climb phase 2) Distributed runner. Runs ON THE MINI and only coordinates: it reaches out to the workers over SSH
// (one way; no worker gets any access back), hands out chunks of a batch's trials, and pulls results back. Nothing
// Minecraft ever runs here.
//
//   node tests/arena/coord.js --batch reference --stage full [--chunk 24] [--time-scale 5] [--only-workers mbp-boss]
//   node tests/arena/coord.js --status --batch reference       # what each worker is doing
//   node tests/arena/coord.js --stop                           # stop every worker's arenas + server, clean
//
// Workers are tests/arena/workers.json (adding one is one line). Each worker: its own checkout at `dir` on the same
// git commit (pushed from here: `git push <ssh>:<dir> HEAD:refs/heads/coord-run`, then a checkout there), its own
// Paper server, `arenas` arenas. Before the first chunk every worker's harness_hash must equal this checkout's.
// gate "always": runs whenever up. gate "idle" (Talon's laptop): only when on AC power, memory pressure fine, and
// HIDIdleTime > 10 min (or 23:00-06:00 Phoenix with no input for 10 min); on any touch / unplug / sleep its arenas
// are stopped at once and its chunk goes back to the queue (results already written are kept: a rerun resumes).
// caffeinate only while a chunk runs (caffeinate -i -w <bulk pid>).
//
// Results: each worker writes results/<batch>/trials.jsonl in its own checkout. The dashboard reads mbp-boss's
// (the worker with "primary": true), so lines from the other workers are pulled here, kept per worker in
// results/<batch>/workers/<name>.jsonl, and appended (once each, by trial_id+seed+repeat) to the primary's
// trials.jsonl. meta.json there is rewritten at the end with the full plan size and the workers.

import { execFileSync, spawnSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '../..');
// plain argument parsing (the Mini's checkout has no node_modules)
const argv = { stage: 'full', chunk: 24, poll: 30 };
for (let i = 2; i < process.argv.length; i++) {
    const k = process.argv[i].replace(/^--/, ''), v = process.argv[i + 1];
    if (['status', 'stop', 'dry'].includes(k)) argv[k] = true;
    else { argv[k] = /^\d+(\.\d+)?$/.test(v) ? Number(v) : v; i++; }
}
argv['time-scale'] ??= Number(JSON.parse(readFileSync(path.join(here, 'workers.json'), 'utf8')).time_scale ?? 1);

const CFG = JSON.parse(readFileSync(path.join(here, 'workers.json'), 'utf8'));
let WORKERS = CFG.workers.filter(w => !w.disabled && w.coord !== false); // (loop) coord: false = loop.js only (night windows, guards)
if (argv['only-workers']) WORKERS = WORKERS.filter(w => argv['only-workers'].split(',').includes(w.name));
const PRIMARY = CFG.workers.find(w => w.primary && !w.disabled);
// (2026-12-29) coord.js kept its results on mbp-boss, retired since; the reference batch it was for is complete and lives in
// the Mini's results/reference. The workers of today are the loop's (coord: false).
if (!PRIMARY || !WORKERS.includes(PRIMARY)) { console.log('coord.js: no primary worker for it in workers.json (mbp-boss retired 2026-12-29; the loop, loop.js, runs the fights now)'); process.exit(1); }
const log = (...a) => console.log(new Date().toLocaleTimeString('en-US', { timeZone: 'America/Phoenix' }), ...a);
const PATHX = 'export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH;'; // non-login SSH has no node on PATH
// (phase 2b) the node the worker's node_modules were built for: on mbp-boss node@22 (gl / canvas are ABI 127;
// /opt/homebrew/bin/node there is 24 and RED's agent dies loading prismarine-viewer: the real "did not join" of 2a)
const nodeOf = (w) => w.node ?? '/opt/homebrew/opt/node@22/bin/node';

function ssh(w, cmd, { timeout = 60000, ok = false } = {}) {
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', w.ssh, `${PATHX} ${cmd}`], { encoding: 'utf8', timeout, maxBuffer: 512 * 1024 * 1024 }); // (the reference's 11 MB trials.jsonl overflowed the 1 MB default: doneIds() undercounted and re-queued finished chunks)
    if (r.status !== 0 && !ok) throw new Error(`${w.name}: ${cmd.slice(0, 80)}: ${r.stderr || r.error}`);
    return (r.stdout || '').trim();
}
const reach = (w) => { try { return ssh(w, 'echo up', { timeout: 15000 }) === 'up'; } catch { return false; } };

// ---- the gate for a borrowed machine ----
function gateOpen(w) {
    if (w.gate !== 'idle') return { open: true };
    try {
        const out = ssh(w, `ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000); exit}'; pmset -g batt | head -1; memory_pressure | tail -1; TZ=America/Phoenix date +%H`, { timeout: 20000 });
        const [idle, batt, mem, hour] = out.split('\n');
        const idleS = Number(idle), free = Number((/(\d+)%/.exec(mem) || [])[1]), h = Number(hour);
        const ac = /AC Power/.test(batt);
        const night = h >= 23 || h < 6;
        const why = [];
        if (!ac) why.push('on battery');
        if (!(free >= (w.min_free_pct ?? 35))) why.push(`memory free ${free}%`);
        if (!(idleS > 600)) why.push(`in use (idle ${idleS}s)`);
        return { open: !why.length, why: why.join(', '), idleS, night };
    } catch (e) { return { open: false, why: 'unreachable / asleep' }; }
}

// ---- code: same commit and harness_hash everywhere ----
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
const COMMIT = git('rev-parse', 'HEAD');
const { harnessHash } = await import('./suite.js');
const HH = harnessHash();

function pushCode(w) {
    // the worker's checkout must accept a push (receive.denyCurrentBranch updateInstead or a detached checkout)
    execFileSync('git', ['push', '-f', `${w.ssh}:${w.dir}`, `HEAD:refs/heads/coord-run`], { cwd: repo, stdio: 'pipe' });
    // (phase 2b) a validation run with --rehash leaves harness.lock changed in the worker's tree: put it back first
    ssh(w, `cd ${w.dir} && git checkout -q -- tests/arena/harness.lock 2>/dev/null; git checkout -q --detach ${COMMIT} && (test -d node_modules || npm ci --silent)`, { timeout: 600000 });
    const hh = ssh(w, `cd ${w.dir} && ${nodeOf(w)} -e "import('./tests/arena/suite.js').then(m=>console.log(m.harnessHash()))"`);
    if (hh !== HH) throw new Error(`${w.name}: harness_hash ${hh} != ${HH}`);
    // the batch's settings file travels with the commit; nothing else is copied
}

// ---- the plan: trial_ids in chunks ----
const { trials } = await import('./suite.js');
let ids = trials().map(t => t.trial_id);
if (argv.only) { const want = String(argv.only).split(','); ids = ids.filter(x => want.includes(x)); } // (phase 2b) small real runs
const chunks = [];
for (let i = 0; i < ids.length; i += argv.chunk) chunks.push({ n: chunks.length, ids: ids.slice(i, i + argv.chunk) });
const repeats = argv.repeats ?? JSON.parse(readFileSync(path.join(here, 'suite.json'), 'utf8')).repeats;

const resDir = (w) => `${w.dir}/tests/arena/results/${argv.batch}`;
const localDir = path.join(here, 'results', argv.batch ?? '_', 'workers');

function bulkRunning(w) { return ssh(w, `pgrep -f "${w.dir}/tests/arena/bulk.js|tests/arena/bulk.js --batch ${argv.batch}" || true`, { ok: true }) !== ''; }
function stopWorker(w, why) {
    log(`${w.name}: stopping (${why})`);
    ssh(w, `cd ${w.dir} && pkill -TERM -f "tests/arena/bulk.js" ; sleep 3; pkill -f "tests/arena/run.js"; pkill -f "caffeinate -i -w"; ARENA_HOME=${w.home} tests/arena/server.sh cleanup >/dev/null 2>&1; true`, { ok: true, timeout: 90000 });
}
function startChunk(w, c) {
    const f = `${resDir(w)}/chunk-${c.n}.txt`, rel = `tests/arena/results/${argv.batch}`; // (phase 2b) after the cd: paths from the checkout
    ssh(w, `mkdir -p ${resDir(w)} && printf '%s\\n' ${c.ids.map(x => `'${x}'`).join(' ')} > ${f}`);
    const env = `ARENA_HOME=${w.home}`;
    ssh(w, `cd ${w.dir} && (${env} tests/arena/server.sh status | grep -q '^running' || ${env} tests/arena/server.sh start >/dev/null 2>&1) && ` +
        `(${env} nohup ${nodeOf(w)} tests/arena/bulk.js --batch ${argv.batch} --stage ${argv.stage} --only-file ${rel}/chunk-${c.n}.txt --workers ${w.arenas} --time-scale ${argv['time-scale']} ` +
        `--repeats ${repeats} --plan-size ${ids.length * repeats}${argv.kind ? ` --kind ${argv.kind}` : ''}${argv.rehash ? ' --rehash' : ''}${argv.note ? ` --note '${String(argv.note).replace(/'/g, '')}'` : ''} ` +
        `>> ${rel}/coord-${w.name}.log 2>&1 & echo $! > ${rel}/coord.pid) && sleep 1 && ` +
        `(nohup caffeinate -i -w $(cat ${rel}/coord.pid) >/dev/null 2>&1 &) ; true`, { timeout: 240000 }); // no idle sleep while (only while) the chunk runs
    log(`${w.name}: chunk ${c.n} (${c.ids.length} trials x ${repeats}) started, ${w.arenas} arenas`);
}

// pull a non-primary worker's lines and add the new ones to the primary's trials.jsonl
const key = (r) => `${r.trial_id}|${r.seed}|${r.repeat}`;
function merge() {
    if (!PRIMARY) return;
    if (!WORKERS.some(w => w !== PRIMARY)) // (phase 2b) only the primary: nothing to pull, just count its lines
        return Number(ssh(PRIMARY, `cat ${resDir(PRIMARY)}/trials.jsonl 2>/dev/null | wc -l`, { ok: true }) || 0);
    const prim = ssh(PRIMARY, `cat ${resDir(PRIMARY)}/trials.jsonl 2>/dev/null || true`, { ok: true, timeout: 120000 });
    const have = new Set(prim.split('\n').filter(Boolean).map(l => { try { return key(JSON.parse(l)); } catch { return ''; } }));
    for (const w of WORKERS) {
        if (w === PRIMARY) continue;
        mkdirSync(localDir, { recursive: true });
        const r = spawnSync('rsync', ['-a', `${w.ssh}:${resDir(w)}/trials.jsonl`, path.join(localDir, `${w.name}.jsonl`)], { timeout: 60000 });
        if (r.status !== 0) continue;
        const add = readFileSync(path.join(localDir, `${w.name}.jsonl`), 'utf8').split('\n').filter(Boolean)
            .filter(l => { try { const k = key(JSON.parse(l)); if (have.has(k)) return false; have.add(k); return true; } catch { return false; } });
        if (add.length) {
            spawnSync('ssh', [PRIMARY.ssh, `cat >> ${resDir(PRIMARY)}/trials.jsonl`], { input: add.join('\n') + '\n', timeout: 60000 });
            log(`merged ${add.length} lines from ${w.name}`);
        }
    }
    return have.size;
}
function doneIds() { // trial_ids with every repeat in the primary's file
    const prim = ssh(PRIMARY, `cat ${resDir(PRIMARY)}/trials.jsonl 2>/dev/null || true`, { ok: true, timeout: 120000 });
    const c = new Map();
    for (const l of prim.split('\n').filter(Boolean)) { try { const r = JSON.parse(l); c.set(r.trial_id, (c.get(r.trial_id) ?? 0) + 1); } catch {} }
    return c;
}

if (argv.stop) { for (const w of WORKERS) if (reach(w)) stopWorker(w, 'asked'); process.exit(0); }
if (!argv.batch) throw new Error('--batch');
if (argv.status) {
    for (const w of WORKERS) log(w.name, reach(w) ? (bulkRunning(w) ? 'running' : 'idle') : 'unreachable', JSON.stringify(gateOpen(w)));
    const c = doneIds(); log(`primary has ${[...c.values()].reduce((a, b) => a + b, 0)} fights of ${ids.length * repeats}`); process.exit(0);
}

// ---- preflight ----
log(`batch ${argv.batch} stage ${argv.stage} commit ${COMMIT.slice(0, 7)} harness ${HH} time-scale ${argv['time-scale']}: ${ids.length} trials x ${repeats} in ${chunks.length} chunks`);
const live = [];
for (const w of WORKERS) {
    if (!reach(w)) { log(`${w.name}: unreachable, skipped`); continue; }
    try { pushCode(w); live.push(w); log(`${w.name}: code ${COMMIT.slice(0, 7)}, harness ${HH} ok`); }
    catch (e) { log(`${w.name}: not used: ${e.message.split('\n')[0]}`); }
}
if (argv.dry) process.exit(0);

// ---- the loop ----
const queue = [...chunks];
const busy = new Map(); // worker name -> chunk
const t0 = Date.now();
let stopping = false;
const finish = (why) => { stopping = true; log(`stopping: ${why}`); for (const w of live) stopWorker(w, why); };
process.on('SIGINT', () => { finish('SIGINT'); process.exit(1); });
process.on('SIGTERM', () => { finish('SIGTERM'); process.exit(1); });
process.on('uncaughtException', (e) => { log(`error: ${e.stack || e}`); finish('coordinator error'); process.exit(1); });
process.on('unhandledRejection', (e) => { log(`error: ${e?.stack || e}`); finish('coordinator error'); process.exit(1); });

{ const c = doneIds(); for (let i = queue.length - 1; i >= 0; i--) if (queue[i].ids.every(id => (c.get(id) ?? 0) >= repeats)) queue.splice(i, 1); }
if (!live.length) { log('no worker usable: nothing started'); process.exit(1); }
let lastN = -1, lastProgress = Date.now(), unusable_since = null;
const STALL_MIN = argv['stall-minutes'] ?? 45, MAX_HOURS = argv['max-hours'] ?? 72;
while (!stopping) {
    for (const w of live) {
        const g = gateOpen(w), cur = busy.get(w.name);
        const up = reach(w);
        if (cur && (!up || !g.open)) { // dropped out or the owner is back: its chunk goes back to the front
            if (up) stopWorker(w, g.why || 'gate closed');
            queue.unshift(cur); busy.delete(w.name); log(`${w.name}: chunk ${cur.n} handed back (${g.why || 'unreachable'})`);
            continue;
        }
        if (cur && !bulkRunning(w)) { busy.delete(w.name); log(`${w.name}: chunk ${cur.n} finished`); }
        if (!busy.has(w.name) && up && g.open && queue.length) {
            const c = queue.shift();
            try { startChunk(w, c); busy.set(w.name, c); } catch (e) { queue.unshift(c); log(`${w.name}: start failed: ${e.message.split('\n')[0]}`); }
        }
    }
    const n = merge();
    // a chunk that finished with fights missing (a runner gave up) goes round again
    if (!queue.length && !busy.size) {
        const c = doneIds();
        const missing = chunks.filter(ch => ch.ids.some(id => (c.get(id) ?? 0) < repeats));
        if (!missing.length || missing.every(ch => (ch.tries = (ch.tries ?? 0) + 1) > 2)) break;
        queue.push(...missing);
    }
    const h = (Date.now() - t0) / 3600000;
    // (phase 2b) never run (or wait) forever: no new fight for STALL_MIN minutes, no worker able to run for as long,
    // or past MAX_HOURS: stop everything and exit
    if (n !== lastN) { lastN = n; lastProgress = Date.now(); }
    if (Date.now() - lastProgress > STALL_MIN * 60000) { finish(`no new fight in ${STALL_MIN} min`); break; }
    if (!busy.size && queue.length) { unusable_since ??= Date.now(); if (Date.now() - unusable_since > STALL_MIN * 60000) { finish('no worker able to run'); break; } } else unusable_since = null;
    if (h > MAX_HOURS) { finish(`past ${MAX_HOURS} h`); break; }
    log(`${n} fights in the primary; queue ${queue.length} chunks; busy ${[...busy].map(([k, v]) => `${k}:${v.n}`).join(' ') || '-'}; ${h > 0.05 ? Math.round(n / h) : '?'}/h overall`);
    await new Promise(r => setTimeout(r, argv.poll * 1000));
}
merge();
if (!stopping) finish('batch complete');
// meta.json on the primary: the whole plan, every worker
const mf = `${resDir(PRIMARY)}/meta.json`;
const meta = JSON.parse(ssh(PRIMARY, `cat ${mf}`));
Object.assign(meta, { stage: argv.stage, plan_size: ids.length * repeats, repeats, time_scale: argv['time-scale'],
    workers: live.map(w => `${w.name}:${w.arenas}`).join(','), coordinated_by: 'coord.js', finished: new Date().toISOString() });
spawnSync('ssh', [PRIMARY.ssh, `cat > ${mf}`], { input: JSON.stringify(meta, null, 1) });
log('done');
process.exit(0);
