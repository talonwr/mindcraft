#!/usr/bin/env node
// Many fights at once: starts N runners (run.js --slot k --shard k/N), each with its own arena 120 blocks apart
// on the one server and its own RED bot, splitting one plan between them. No videos. Every result goes to one
// JSONL; at the end it prints fights/hour and the summary with confidence intervals.
//
//   node tests/arena/bulk.js --workers 6 --scenarios skeleton_ring,horde10 --tiers iron,diamond \
//       --envs open,forest --repeats 10 --out results/bulk/r3.jsonl --label base --picker nearest [--minutes 20]
//
// Real time: the bot's code runs on wall-clock timers, so the server is never sped up.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { spawn } from 'child_process';
import { mkdirSync, existsSync, readFileSync, openSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { summarizeCI } from './summary.js';
import { execSync } from 'child_process';
import { SUITE, trials, seedOf, screenTrials, harnessHash, expectedHarnessHash, LOCK_FILE, codeHash, validateBatch, readTrials } from './suite.js';
import { resolveSettings } from '../../src/agent/fight/settings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = yargs(hideBin(process.argv))
    .option('workers', { type: 'number', default: 6 })
    .option('scenarios', { type: 'string' })
    .option('tiers', { type: 'string' })
    .option('stage', { choices: ['screen', 'full'], describe: '(climb) screen: the 50 hardest trials by the reference, once; full: the whole suite x repeats. Needs --batch (batches/<batch>.json)' })
    .option('exam', { type: 'boolean', default: false, describe: '(climb) the held-out exam seeds instead (results/<batch>/exam.jsonl); never for keep/revert' })
    .option('rehash', { type: 'boolean', default: false, describe: '(climb) a human-directed run: accept a changed harness and write its hash to harness.lock' })
    .option('seed-set', { type: 'string', describe: '(climb) seeds from this set instead of the batch name (to pair two batches on the same seeds)' })
    .option('only-file', { type: 'string', describe: '(climb) file with trial_ids, one a line (a chunk from coord.js)' })
    .option('only', { type: 'string', describe: '(climb) comma list of trial_ids to run (time-scale checks, smoke tests)' })
    .option('envs', { type: 'string', default: 'open' })
    .option('repeats', { type: 'number', describe: 'legacy runs: default 10; --stage full: default suite.json repeats' })
    .option('batch', { type: 'string', describe: 'short id: results go in results/<batch>/fights.jsonl with meta.json beside it' })
    .option('note', { type: 'string', default: '', describe: 'plain-English line for meta.json: what this batch tests (the dashboard shows it)' })
    .option('out', { type: 'string', describe: 'the JSONL every result is appended to (default results/<batch>/fights.jsonl)' })
    .option('label', { type: 'string', default: '' })
    .option('picker', { type: 'string' })
    .option('max-time', { type: 'number', default: 90 })
    .option('minutes', { type: 'number', describe: 'stop the runners after this long (a fight under way is lost)' })
    .option('time-scale', { type: 'number', default: 1, describe: 'game clock N x real time (server /tick rate 20N, bots on a scaled clock); every runner on the server must use the same' })
    .option('kind', { type: 'string', describe: '(phase 2b) meta.kind: "test" for validation batches (the dashboard leaves them out)' })
    .option('plan-size', { type: 'number', describe: '(phase 2b) coord.js: the whole batch plan size for meta.json (a chunk plans only its part)' })
    .option('first-slot', { type: 'number', default: 1 })
    .option('set', { type: 'array', default: [], describe: 'KEY=VALUE environment for the bots (a candidate switched on by a variable)' })
    .strict().parse();

if (argv['time-scale'] !== 1) { // (r4) every runner, bot and watcher on a clock N times as fast, the server at 20*N ticks
    process.env.RED_TIME_SCALE = String(argv['time-scale']);
    process.env.RED_TIME_EPOCH = String(Date.now());
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --import ${path.join(here, 'timescale.mjs')}`.trim();
}
for (const kv of argv.set) { const i = String(kv).indexOf('='); process.env[String(kv).slice(0, i)] = String(kv).slice(i + 1); }
if (!argv.batch && !argv.out) throw new Error('--batch or --out');
let PLAN_FILE = null;
if (argv.stage) { // ---- (climb) a batch: settings file, harness check, seeds, plan, meta.json ----
    const bfile = path.join(here, 'batches', `${argv.batch}.json`);
    if (!existsSync(bfile)) throw new Error(`no ${bfile}`);
    const bdoc = JSON.parse(readFileSync(bfile, 'utf8'));
    const errs = validateBatch(bdoc);
    if (errs.length) throw new Error(`${bfile} fails batch.schema.json:\n  ${errs.join('\n  ')}`);
    const hh = harnessHash(), want = expectedHarnessHash();
    if (want !== hh) {
        if (!argv.rehash) throw new Error(`harness_hash ${hh} differs from harness.lock (${want}): a locked file changed. A human-directed run may pass --rehash.`);
        writeFileSync(LOCK_FILE, hh + '\n'); console.log(`harness.lock set to ${hh}`);
    }
    process.env.RED_BATCH_SETTINGS = bfile;
    const settings = resolveSettings(bdoc);
    const all = trials();
    let picked, repeats, seed_set;
    if (argv.exam) { picked = all; repeats = SUITE.exam.repeats; seed_set = SUITE.exam.seed_set; }
    else if (argv.stage === 'screen') {
        const ref = readTrials(JSON.parse(readFileSync(path.join(here, 'north-star.json'), 'utf8')).difficulty_weighting.reference_batch);
        const { trialScores } = await import('./score.js');
        picked = screenTrials(all, trialScores(ref)); repeats = 1; seed_set = argv.batch;
    } else { picked = all; repeats = argv.repeats ?? SUITE.repeats; seed_set = argv.batch; }
    if (argv['seed-set']) seed_set = argv['seed-set'];
    if (argv['only-file']) argv.only = readFileSync(argv['only-file'], 'utf8').split('\n').map(x => x.trim()).filter(Boolean).join(',');
    if (argv.only) { const ids = argv.only.split(','); picked = all.filter(x => ids.includes(x.trial_id)); }
    const plan = [];
    for (let r = 0; r < repeats; r++) for (const x of picked) plan.push({ ...x, repeat: r, seed: seedOf(seed_set, x.trial_id, r) });
    // interleave so every runner gets a mix (and the first hour covers every enemy kind)
    const file = argv.exam ? 'exam.jsonl' : 'trials.jsonl';
    argv.out = argv.out ?? path.join(here, 'results', argv.batch, file);
    mkdirSync(path.join(here, 'results', argv.batch), { recursive: true });
    PLAN_FILE = path.join(here, 'results', argv.batch, `plan-${argv.exam ? 'exam' : argv.stage}.json`);
    writeFileSync(PLAN_FILE, JSON.stringify(plan));
    const git = (c) => { try { return execSync(`git ${c}`, { cwd: path.join(here, '../..') }).toString().trim(); } catch { return ''; } };
    const mf = path.join(here, 'results', argv.batch, 'meta.json');
    const old = existsSync(mf) ? JSON.parse(readFileSync(mf, 'utf8')) : {};
    const stage = old.stage === 'full' || argv.stage === 'full' ? 'full' : 'screen';
    writeFileSync(mf, JSON.stringify({ batch: argv.batch, note: argv.note || bdoc.note || old.note || '', created: old.created ?? new Date().toISOString(), stage,
        git_commit: git('rev-parse --short HEAD') + (git('status --porcelain -- src') ? '+dirty' : ''), code_hash: codeHash(settings), settings,
        suite_version: SUITE.suite_version, harness_hash: hh, repeats: argv.stage === 'full' ? repeats : (old.repeats ?? repeats), time_scale: argv['time-scale'],
        plan_size: argv['plan-size'] ?? plan.length, workers: argv.workers, ...(argv.kind ?? old.kind ? { kind: argv.kind ?? old.kind } : {}) }, null, 1));
    console.log(`batch ${argv.batch}: stage ${argv.stage}${argv.exam ? ' (exam)' : ''}, ${plan.length} trials planned, harness ${hh}`);
}
const out = path.resolve(argv.out ?? path.join(here, 'results', argv.batch, 'fights.jsonl'));
mkdirSync(path.dirname(out), { recursive: true });
const metaFile = path.join(path.dirname(out), argv.stage ? 'bulk-meta.json' : 'meta.json');
const oldMeta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};
writeFileSync(metaFile, JSON.stringify({ ...oldMeta, batch: argv.batch ?? path.basename(path.dirname(out)), label: argv.label, note: argv.note || oldMeta.note || '',
    scenarios: argv.scenarios, tiers: argv.tiers, envs: argv.envs, repeats: argv.repeats, workers: argv.workers, set: argv.set,
    started: oldMeta.started ?? new Date().toISOString() }, null, 1));
const lines = () => existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const before = lines().length;
const t0 = Date.now();
const name = argv.batch ? `${argv.batch}/runners` : `bulk-${argv.label || 'run'}-${new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19)}`;
const kids = [], fails = [], total_fails = [], gave_up = [];
let stopping = false;
// a runner that dies before its share is done (killed, a bot that dropped out) is started again: it resumes from
// its own runs.jsonl, so nothing is run twice
function startWorker(i) {
    const slot = argv['first-slot'] + i;
    const what = PLAN_FILE ? ['--plan', PLAN_FILE, '--batch', argv.batch] : ['--scenarios', argv.scenarios, '--tiers', argv.tiers, '--envs', argv.envs, '--repeats', argv.repeats ?? 10];
    const args = [path.join(here, 'run.js'), '--slot', slot, '--shard', `${i + 1}/${argv.workers}`, ...what, '--out', out, '--name', `${name}/w${slot}`,
        '--max-time', argv['max-time'], '--label', argv.label, ...(argv.note ? ['--note', argv.note] : []), ...(argv.picker ? ['--picker', argv.picker] : [])].map(String);
    mkdirSync(path.join(here, 'results', name, `w${slot}`), { recursive: true });
    const log = openSync(path.join(here, 'results', name, `w${slot}`, 'runner.log'), 'a');
    const kid = spawn(process.execPath, args, { stdio: ['ignore', log, log] });
    kids[i] = kid;
    const started = Date.now();
    // (phase 2b) never retry forever: a runner that fails 3 times in a row inside 3 minutes, or 12 times in all, is
    // given up (its share is left for a rerun, which resumes)
    return new Promise(resolve => kid.on('exit', (code) => {
        if (code !== 0 && !stopping) {
            fails[i] = Date.now() - started < 180000 ? (fails[i] ?? 0) + 1 : 1; total_fails[i] = (total_fails[i] ?? 0) + 1;
            if (fails[i] >= 3 || total_fails[i] >= 12) { console.log(`runner ${slot} exited (${code}): given up after ${total_fails[i]} failures`); gave_up.push(slot); return resolve(); }
            console.log(`runner ${slot} exited (${code}), starting it again`); setTimeout(() => startWorker(i).then(resolve), 5000);
        }
        else resolve();
    }));
}
const done = [];
for (let i = 0; i < argv.workers; i++) {
    done.push(startWorker(i));
    await new Promise(r => setTimeout(r, 4000)); // the bots join one after another, not all at once
}
// (climb phase 2) adaptive pacer: the server's tick rate goes up to 20*N while MSPT leaves room, held in a band,
// backed off when the server cannot keep up. The bots' clocks follow the ticks the server actually runs
// (timescale.mjs), so the pacer changes speed, never the fight.
const pace = { rates: [], mspt: [] };
let pacer = null, pacerRcon = null;
if (argv['time-scale'] !== 1) {
    const { Rcon } = await import('../challenges/lib/rcon.js');
    const { CONFIG } = await import('./config.js');
    const rc = new Rcon(CONFIG.host, CONFIG.rcon_port, CONFIG.rcon_password);
    await rc.connect(); pacerRcon = rc;
    const maxRate = 20 * argv['time-scale'];
    let r = maxRate;
    await rc.run(`tick rate ${r}`);
    pacer = setInterval(async () => {
        try {
            const q = await rc.run('tick query');
            const m = /average time per tick[^\d]*([\d.]+)/i.exec(String(q).replace(/§./g, '')) || /([\d.]+)\s*ms/.exec(String(q).replace(/§./g, ''));
            const mspt = m ? Number(m[1]) : NaN;
            if (!Number.isFinite(mspt)) return;
            const budget = 1000 / r;
            let next = r;
            if (mspt > 0.9 * budget) next = Math.max(20, Math.floor(r * 0.85));       // behind: back off
            else if (mspt < 0.6 * budget && r < maxRate) next = Math.min(maxRate, Math.ceil(r * 1.1)); // room: raise
            if (next !== r) { r = next; await rc.run(`tick rate ${r}`); }
            pace.rates.push(r); pace.mspt.push(mspt);
        } catch (e) {}
    }, 3000);
}
const stopAll = () => { if (stopping) return; stopping = true; for (const k of kids) if (k.exitCode === null) k.kill('SIGTERM'); };
process.on('SIGINT', stopAll);
process.on('SIGTERM', stopAll);
if (argv.minutes) setTimeout(stopAll, argv.minutes * 60000);
const progress = setInterval(() => {
    const n = lines().length - before, h = (Date.now() - t0) / 3600000;
    console.log(`${new Date().toLocaleTimeString()} ${n} fights, ${Math.round(n / h)}/hour`);
}, 60000);
await Promise.all(done);
clearInterval(progress);
const all = lines();
const mine = all.slice(before);
const hours = (Date.now() - t0) / 3600000;
console.log(`\n${mine.length} fights in ${(hours * 60).toFixed(1)} min with ${argv.workers} arenas: ${Math.round(mine.length / hours)} fights/hour`);
if (!PLAN_FILE) console.log(summarizeCI(mine, `Bulk ${name}`));
writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, 'utf8')), finished: new Date().toISOString(), fights: lines().length,
    fights_per_hour: Math.round(mine.length / hours), runners_given_up: gave_up,
    ...(pace.rates.length ? { tick_rate_mean: Math.round(pace.rates.reduce((a, b) => a + b, 0) / pace.rates.length), mspt_mean: +(pace.mspt.reduce((a, b) => a + b, 0) / pace.mspt.length).toFixed(2) } : {}) }, null, 1));
if (pacer) { clearInterval(pacer); try { await pacerRcon.run('tick rate 20'); pacerRcon.close?.(); } catch (e) {} } // (phase 2b) the server back at 20 TPS
process.exit(gave_up.length === argv.workers ? 2 : 0); // (the --minutes timer would keep it alive); 2: every runner failed
