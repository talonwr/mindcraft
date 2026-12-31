#!/usr/bin/env node
// Keeps every arena of one worker busy (loop.js starts it there, one per worker). bulk.js splits a chunk between the
// arenas up front and ends with its slowest one, so at real time most arenas stood empty behind a few long fights.
// Here the loop queues several chunks at once and an arena that is done takes the next few fights of any of them.
//
//   ARENA_HOME=... node tests/arena/pool.js
//
// ARENA_HOME/pool: arenas (how many slots may fight now), jobs/<id>.json (from loop.js poolSubmit; plan by bulk.js
// --workers 0, so seeds, harness check and meta.json stay bulk.js's), done/<id>.json (every fight of it fought, or given up
// after 3 tries), status.json ({ unassigned, busy }). Fights run in run.js exactly as under bulk.js. Not a locked file.
import { spawn } from 'child_process';
import { readFileSync, writeFileSync, renameSync, readdirSync, existsSync, mkdirSync, openSync, closeSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(process.env.ARENA_HOME, 'pool');
const RUNNER = process.env.POOL_RUNNER ?? path.join(here, 'run.js'); // (a test's own)
const SHARE = Number(process.env.POOL_SHARE ?? 6), GAP = Number(process.env.POOL_GAP_MS ?? 4000), RETRY = Number(process.env.POOL_RETRY_MS ?? 5000);
const IDLE_MS = 10 * 60000; // nothing to fight this long: the loop is gone or has no work, and starts a new pool when it does
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const put = (f, o) => { writeFileSync(f + '.tmp', JSON.stringify(o)); renameSync(f + '.tmp', f); };
const key = (x) => `${x.trial_id}|${x.seed}`; // as run.js counts a fight as fought
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
for (const d of ['jobs', 'done', 'plans']) mkdirSync(path.join(DIR, d), { recursive: true });

const jobs = new Map(), kids = new Set();
let stopping = false, lastWork = Date.now(), lastSpawn = 0, busy = 0;
const fought = (job) => new Set(existsSync(job.out) ? readFileSync(job.out, 'utf8').split('\n').filter(Boolean).map(l => { try { return key(JSON.parse(l)); } catch { return null; } }) : []);
function settle(job) {
    if (job.done || job.pending.length || job.inflight) return;
    job.done = true;
    put(path.join(DIR, 'done', `${job.id}.json`), { id: job.id, at: new Date().toISOString(), gave_up: job.gave_up });
    log(`${job.id}: done${job.gave_up ? `, ${job.gave_up} fights given up` : ''}`);
}
function scan() {
    for (const f of readdirSync(path.join(DIR, 'jobs')).filter(x => x.endsWith('.json')).sort()) {
        if (jobs.has(f)) continue;
        const j = JSON.parse(readFileSync(path.join(DIR, 'jobs', f), 'utf8')), have = fought(j);
        const job = { ...j, pending: j.plan.filter(p => !have.has(key(p))), inflight: 0, gave_up: 0, tries: new Map() };
        delete job.plan; jobs.set(f, job);
        log(`${job.id}: ${job.pending.length} fights to do, ${have.size} of the batch already there`);
        settle(job);
    }
    put(path.join(DIR, 'status.json'), { at: new Date().toISOString(), unassigned: [...jobs.values()].reduce((n, j) => n + j.pending.length, 0), busy });
}
const arenas = () => { try { return Number(readFileSync(path.join(DIR, 'arenas'), 'utf8')) || 0; } catch { return 0; } };

function runShare(slot, job, share) {
    const name = `${job.batch}/runners/w${slot}`, dir = path.join(here, 'results', name), plan = path.join(DIR, 'plans', `w${slot}.json`);
    mkdirSync(dir, { recursive: true }); put(plan, share);
    const fd = openSync(path.join(dir, 'runner.log'), 'a');
    const kid = spawn(process.execPath, [RUNNER, '--slot', slot, '--plan', plan, '--batch', job.batch, '--out', job.out, '--name', name, '--max-time', 90, '--label', ''].map(String),
        { stdio: ['ignore', fd, fd], env: { ...process.env, RED_BATCH_SETTINGS: job.settings } });
    closeSync(fd); kids.add(kid);
    return new Promise(r => { const end = (code) => { kids.delete(kid); r(code); }; kid.on('exit', end); kid.on('error', () => end(-1)); });
}
async function slotLoop(slot, i) {
    let fails = 0;
    while (!stopping) {
        const job = i < arenas() ? [...jobs.values()].find(j => j.pending.length) : null;
        // the bots join one after another, not all at once
        if (!job || Date.now() - lastSpawn < GAP) { await sleep(job ? 250 : 1000); continue; }
        lastSpawn = Date.now();
        const share = job.pending.splice(0, SHARE), t0 = Date.now();
        job.inflight++; busy++;
        const code = await runShare(slot, job, share);
        busy--; job.inflight--; lastWork = Date.now();
        if (stopping) return;
        const have = fought(job), left = share.filter(p => !have.has(key(p)));
        for (const p of left) { const n = (job.tries.get(key(p)) ?? 0) + 1; job.tries.set(key(p), n); if (n < 3) job.pending.push(p); else job.gave_up++; }
        settle(job);
        if (code === 0 && !left.length) { fails = 0; continue; }
        fails = Date.now() - t0 < 180000 ? fails + 1 : 1;
        log(`slot ${slot}: runner exited (${code}), ${left.length} of ${share.length} fights of ${job.batch} not fought`);
        await sleep(fails >= 3 ? 36 * RETRY : RETRY);
    }
}
const stop = async () => { if (stopping) return; stopping = true; for (const k of kids) k.kill('SIGTERM'); for (let i = 0; i < 20 && kids.size; i++) await sleep(100); process.exit(0); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);

const FIRST = Number(process.env.POOL_FIRST_SLOT ?? 1), MAX = Number(process.env.POOL_MAX_SLOTS ?? arenas());
scan();
for (let i = 0; i < MAX; i++) slotLoop(FIRST + i, i).catch((e) => { console.error(e); process.exit(1); });
while (!stopping) {
    await sleep(1000);
    try { scan(); } catch (e) { log(`scan: ${e.message}`); }
    if (busy || [...jobs.values()].some(j => j.pending.length)) lastWork = Date.now();
    if (Date.now() - lastWork > IDLE_MS) { log('nothing to fight for 10 min: ending'); process.exit(0); }
}
