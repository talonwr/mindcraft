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

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = yargs(hideBin(process.argv))
    .option('workers', { type: 'number', default: 6 })
    .option('scenarios', { type: 'string', demandOption: true })
    .option('tiers', { type: 'string', demandOption: true })
    .option('envs', { type: 'string', default: 'open' })
    .option('repeats', { type: 'number', default: 10 })
    .option('batch', { type: 'string', describe: 'short id: results go in results/<batch>/fights.jsonl with meta.json beside it' })
    .option('note', { type: 'string', default: '', describe: 'plain-English line for meta.json: what this batch tests (the dashboard shows it)' })
    .option('out', { type: 'string', describe: 'the JSONL every result is appended to (default results/<batch>/fights.jsonl)' })
    .option('label', { type: 'string', default: '' })
    .option('picker', { type: 'string' })
    .option('max-time', { type: 'number', default: 90 })
    .option('minutes', { type: 'number', describe: 'stop the runners after this long (a fight under way is lost)' })
    .option('time-scale', { type: 'number', default: 1, describe: 'game clock N x real time (server /tick rate 20N, bots on a scaled clock); every runner on the server must use the same' })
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
const out = path.resolve(argv.out ?? path.join(here, 'results', argv.batch, 'fights.jsonl'));
mkdirSync(path.dirname(out), { recursive: true });
const metaFile = path.join(path.dirname(out), 'meta.json');
const oldMeta = existsSync(metaFile) ? JSON.parse(readFileSync(metaFile, 'utf8')) : {};
writeFileSync(metaFile, JSON.stringify({ ...oldMeta, batch: argv.batch ?? path.basename(path.dirname(out)), label: argv.label, note: argv.note || oldMeta.note || '',
    scenarios: argv.scenarios, tiers: argv.tiers, envs: argv.envs, repeats: argv.repeats, workers: argv.workers, set: argv.set,
    started: oldMeta.started ?? new Date().toISOString() }, null, 1));
const lines = () => existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const before = lines().length;
const t0 = Date.now();
const name = argv.batch ? `${argv.batch}/runners` : `bulk-${argv.label || 'run'}-${new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19)}`;
const kids = [];
let stopping = false;
// a runner that dies before its share is done (killed, a bot that dropped out) is started again: it resumes from
// its own runs.jsonl, so nothing is run twice
function startWorker(i) {
    const slot = argv['first-slot'] + i;
    const args = [path.join(here, 'run.js'), '--slot', slot, '--shard', `${i + 1}/${argv.workers}`, '--scenarios', argv.scenarios,
        '--tiers', argv.tiers, '--envs', argv.envs, '--repeats', argv.repeats, '--out', out, '--name', `${name}/w${slot}`,
        '--max-time', argv['max-time'], '--label', argv.label, ...(argv.note ? ['--note', argv.note] : []), ...(argv.picker ? ['--picker', argv.picker] : [])].map(String);
    mkdirSync(path.join(here, 'results', name, `w${slot}`), { recursive: true });
    const log = openSync(path.join(here, 'results', name, `w${slot}`, 'runner.log'), 'a');
    const kid = spawn(process.execPath, args, { stdio: ['ignore', log, log] });
    kids[i] = kid;
    return new Promise(resolve => kid.on('exit', (code) => {
        if (code !== 0 && !stopping) { console.log(`runner ${slot} exited (${code}), starting it again`); setTimeout(() => startWorker(i).then(resolve), 5000); }
        else resolve();
    }));
}
const done = [];
for (let i = 0; i < argv.workers; i++) {
    done.push(startWorker(i));
    await new Promise(r => setTimeout(r, 4000)); // the bots join one after another, not all at once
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
console.log(summarizeCI(mine, `Bulk ${name}`));
writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(readFileSync(metaFile, 'utf8')), finished: new Date().toISOString(), fights: lines().length,
    fights_per_hour: Math.round(mine.length / hours) }, null, 1));
process.exit(0); // (the --minutes timer would keep it alive)
