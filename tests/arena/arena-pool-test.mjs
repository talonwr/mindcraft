// pool.js with a made-up runner (no Minecraft):  node tests/arena/arena-pool-test.mjs
// Two batches with a few very long fights: no arena waits for them, every fight is fought once, a runner that dies is made
// up for, a fight that never works is given up after 3 tries, and a stop leaves no runner behind.
import assert from 'assert';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, renameSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url)), home = mkdtempSync(path.join(os.tmpdir(), 'pool-')), dir = path.join(home, 'pool');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const runner = path.join(home, 'runner.mjs');
writeFileSync(runner, `import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'fs';
const a = (k) => process.argv[process.argv.indexOf(k) + 1], out = a('--out');
for (const p of JSON.parse(readFileSync(a('--plan'), 'utf8'))) {
    if (p.trial_id === 'dies-once' && !existsSync(out + '.died')) { writeFileSync(out + '.died', ''); process.exit(1); }
    if (p.trial_id === 'never') process.exit(1);
    await new Promise(r => setTimeout(r, p.ms));
    appendFileSync(out, JSON.stringify({ trial_id: p.trial_id, seed: p.seed, slot: a('--slot'), settings: process.env.RED_BATCH_SETTINGS }) + '\\n');
}`);
mkdirSync(path.join(dir, 'jobs'), { recursive: true }); writeFileSync(path.join(dir, 'arenas'), '4');
const ids = [];
const submit = (id, plan) => { const out = path.join(home, id + '.jsonl'); ids.push(id); writeFileSync(path.join(dir, 'jobs', id + '.tmp'), JSON.stringify({ id, batch: `pooltest-${process.pid}`, plan, out, settings: id })); renameSync(path.join(dir, 'jobs', id + '.tmp'), path.join(dir, 'jobs', id + '.json')); return out; };
const lines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const plan = (n, ms) => [...Array(n).keys()].map(i => ({ trial_id: `t${i}`, seed: 's', ms }));
const A = submit('a', [{ trial_id: 'long', seed: 's', ms: 6000 }, ...plan(24, 60), { trial_id: 'dies-once', seed: 's', ms: 10 }]);
const pool = spawn(process.execPath, [path.join(here, 'pool.js')], { env: { ...process.env, ARENA_HOME: home, POOL_RUNNER: runner, POOL_GAP_MS: '30', POOL_RETRY_MS: '50', POOL_MAX_SLOTS: '4' }, stdio: 'inherit' });
try {
    await sleep(1500);
    const B = submit('b', [...plan(40, 60), { trial_id: 'never', seed: 's', ms: 0 }]);
    for (let i = 0; i < 40 && !existsSync(path.join(dir, 'done', 'b.json')); i++) await sleep(100);
    assert(existsSync(path.join(dir, 'done', 'b.json')), 'b is done'); assert(!existsSync(path.join(dir, 'done', 'a.json')), 'while a still has its long fight');
    assert.equal(lines(B).length, 40); assert.equal(JSON.parse(readFileSync(path.join(dir, 'done', 'b.json'))).gave_up, 1);
    for (let i = 0; i < 100 && !existsSync(path.join(dir, 'done', 'a.json')); i++) await sleep(100);
    const a = lines(A); assert.equal(a.length, 26); assert.equal(new Set(a.map(l => l.trial_id)).size, 26, 'each once'); assert(a.every(l => l.settings === 'a')); assert(lines(B).every(l => l.settings === 'b'));
    const C = submit('c', plan(4, 60000)); await sleep(5000); assert.equal(JSON.parse(readFileSync(path.join(dir, 'status.json'))).busy, 1);
    pool.kill('SIGTERM'); await new Promise(r => pool.on('exit', r)); await sleep(200);
    let left = true; try { left = (await new Promise(r => { const p = spawn('pgrep', ['-f', runner]); p.on('exit', r); })) === 0; } catch {} assert(!left, 'no runner left'); assert.equal(lines(C).length, 0);
    console.log('pool.js: ok');
} finally { pool.kill('SIGKILL'); rmSync(home, { recursive: true, force: true }); rmSync(path.join(here, 'results', `pooltest-${process.pid}`), { recursive: true, force: true }); }
