#!/usr/bin/env node
// (lab) Replays ONE fight so an agent can see why RED lost it: runs the trial again on mbp-boss in the smoke checkout
// (~/builds/mc-arena-smoke, arena slot 20; 21 for the --vs side), with run.js --timeline and --record, then pulls back
// to results/replays/<id>/ on the Mini: timeline.jsonl, summary.txt, 4-8 PNG frames at the key moments, the MP4, and
// replay.json (what was run, every path). Prints one JSON object (lab.js style; {"error"} and exit 1 on an error).
//
//   node tests/arena/replay.js --batch loop-0042 --trial 'horde20|iron|open|blocks|none' [--repeat 0]
//   node tests/arena/replay.js --settings my.json --trial '...' --seed 1a2b3c4d5e6f     (or --seed-set NAME [--repeat r])
//   node tests/arena/replay.js --batch loop-0042 --trial '...' --vs reference             (the same fight with B2's settings, side by side)
// Default seed: the one the batch's own result for that trial (and repeat) used. Default code: this checkout's HEAD
// (--commit to pick another; it must have src/agent/timeline.js). Default time scale: the result line's, at most 5
// (--time-scale N): the recording is real time, and at 10x the viewer shows little. Never the loop's slots 1-6.
//
// Also a module: summarize(timelineLines) and keyMoments(...) for lab.js.

import { spawnSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, rmSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { trials, seedOf } from './suite.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.join(here, '../..');
const RES = process.env.LAB_RESULTS ? path.resolve(process.env.LAB_RESULTS) : path.join(here, 'results');
const SMOKE = { home: 'builds/mc-arena-smoke', dir: 'builds/mc-arena-smoke/mindcraft', slots: [20, 21], heap: '2G' };
const NODE = '/opt/homebrew/opt/node@22/bin/node'; // on mbp-boss
const FFMPEG = process.env.ARENA_FFMPEG ?? '/opt/homebrew/bin/ffmpeg'; // on the Mini
const MAX_SCALE = 5;

class ReplayError extends Error {}
const fail = (m) => { throw new ReplayError(m); };
const readJSON = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
const readLines = (f) => existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : [];
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------- reading a timeline ----------------
/** {head, samples, events, end} from the lines of ONE fight's timeline. */
export function parseTimeline(lines) {
    const L = lines.map(l => typeof l === 'string' ? JSON.parse(l) : l);
    return { head: L.find(l => l.k === 'fight') ?? {}, samples: L.filter(l => l.k === 's'), events: L.filter(l => l.k === 'e'), end: L.find(l => l.k === 'end') ?? {} };
}
const sampleAt = (S, t) => S.reduce((b, s) => !b || Math.abs(s.t - t) < Math.abs(b.t - t) ? s : b, null);
const kind = (who) => String(who ?? '?').replace(/#\d+$/, '');
const counts = (xs) => { const c = {}; for (const x of xs) c[x] = (c[x] ?? 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k, n]) => n > 1 ? `${k} x${n}` : k).join(', '); };
const fmtT = (t) => `t=${t.toFixed(1).padStart(5)}s`;

/** The moments that matter, and the frames to take: [{t, label}] (4-8). */
export function keyMoments(tl) {
    const { samples: S, events: E, end } = tl;
    const hits = E.filter(e => e.ev === 'hit_taken');
    const contactHit = E.find(e => e.ev === 'hit_taken' || (e.ev === 'hit' && !e.by)); // RED hit, or hit by a mob (not the golem's or companion's blows)
    const contactNear = S.find(s => (s.mobs ?? []).some(m => m[0] !== 'companion' && m[0] !== 'iron_golem' && m[6] <= 3.5));
    const first_contact = [contactHit?.t, contactNear?.t].filter(x => x !== undefined).sort((a, b) => a - b)[0] ?? null;
    // the biggest damage spike: most damage taken in a 2 s window
    let spike = null;
    for (const h of hits) {
        const w = hits.filter(x => x.t >= h.t && x.t < h.t + 2);
        const dmg = w.reduce((a, x) => a + (x.dmg ?? 0), 0);
        if (!spike || dmg > spike.dmg) spike = { t: h.t, to: w.at(-1).t, dmg: r1(dmg), n: w.length, by: counts(w.map(x => kind(x.by))) };
    }
    const kills = E.filter(e => e.ev === 'kill');
    const death = E.find(e => e.ev === 'death') ?? (end.outcome === 'died' ? { t: end.t } : null);
    const frames = [{ t: Math.min(0.5, end.t ?? 0.5), label: 'start' }];
    if (first_contact !== null) frames.push({ t: first_contact, label: 'first-contact' });
    if (spike && spike.dmg > 0) frames.push({ t: (spike.t + spike.to) / 2, label: 'damage-spike' });
    if (death) { frames.push({ t: Math.max(0, death.t - 2), label: 'before-death' }); frames.push({ t: Math.max(0, death.t - 0.3), label: 'death' }); } // (he respawns outside at once)
    else if (kills.length) frames.push({ t: kills.at(-1).t, label: 'last-kill' });
    else frames.push({ t: end.t ?? 0, label: 'end' });
    // fill to 6 with the first kill and the middle of the longest quiet stretch
    if (kills.length && !frames.some(f => Math.abs(f.t - kills[0].t) < 1.5)) frames.push({ t: kills[0].t, label: 'first-kill' });
    for (let i = 0; frames.length < 6 && i < 3; i++) {
        let gap = null; const s = [...frames.map(f => f.t), end.t ?? 0].sort((a, b) => a - b);
        for (let j = 1; j < s.length; j++) if (!gap || s[j] - s[j - 1] > gap[1] - gap[0]) gap = [s[j - 1], s[j]];
        if (!gap || gap[1] - gap[0] < 3) break;
        frames.push({ t: r1((gap[0] + gap[1]) / 2), label: 'mid' });
    }
    const out = [];
    const PRI = ['death', 'damage-spike', 'first-contact', 'last-kill', 'before-death', 'start', 'end', 'first-kill', 'mid'];
    for (const f of [...frames].sort((a, b) => PRI.indexOf(a.label) - PRI.indexOf(b.label))) if (!out.some(o => Math.abs(o.t - f.t) < 1)) out.push({ ...f, t: r1(f.t) });
    out.sort((a, b) => a.t - b.t);
    return { first_contact, spike, kills, death, frames: out.slice(0, 8) };
}

/** A short text: what happened, second by second at the moments that matter. */
export function summarize(tl, { maxLines = 45 } = {}) {
    const { head: H, samples: S, events: E, end } = tl;
    const K = keyMoments(tl);
    const out = [];
    const mobsList = counts(H.mobs ?? []);
    out.push(`Fight: ${H.trial_id ?? `${H.scenario}|${H.tier}|${H.env}`} seed ${H.seed} (repeat ${H.repeat}), batch ${H.batch ?? '-'}, code ${H.commit ?? '?'}, time scale ${H.time_scale}`);
    out.push(`Enemies: ${mobsList}${H.golem ? ' + an iron golem (ally)' : ''}; companion: ${H.companion ?? 'none'}; kit: ${(H.kit ?? []).join(', ')}`);
    out.push(`Result: ${end.outcome === 'died' ? `DIED at ${end.t}s (${end.death_cause ?? 'cause unknown'})` : end.outcome === 'cleared' ? `cleared at ${end.t}s` : `${end.outcome} at ${end.t}s`}; kills ${end.kills}/${end.mobs}; damage taken ${end.damage_taken}, blocked ${end.damage_blocked}; hits taken by ${JSON.stringify(end.hits_taken_by ?? {})}${end.golem_hits ? `; GOLEM HITS ${end.golem_hits}` : ''}${end.companion ? `; companion ${end.companion.survived ? `survived (${end.companion.health_left})` : `died (${end.companion.death_cause})`}` : ''}`);
    const blocks = E.filter(e => e.ev === 'block').length, landed = E.filter(e => e.ev === 'hit').filter(e => !e.by).length, taken = E.filter(e => e.ev === 'hit_taken');
    out.push(`Totals: ${landed} hits landed, ${taken.length} hits taken (${counts(taken.map(e => kind(e.by) + (e.via ? `/${e.via}` : '')))}), ${blocks} blocked by the shield, ${E.filter(e => e.ev === 'near').length} projectiles within 4 blocks`);
    if (K.spike) out.push(`Biggest damage spike: ${K.spike.dmg} damage in ${r1(K.spike.to - K.spike.t) || 0.1}s from t=${K.spike.t}s (${K.spike.n} hits: ${K.spike.by})`);
    // what he spent the fight doing
    const tags = {}; for (const s of S) for (const d of s.do ?? []) { const k = d.replace(/:.*/, ''); tags[k] = (tags[k] ?? 0) + 1; }
    if (S.length) out.push(`Time spent (share of 0.5 s samples): ${Object.entries(tags).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${Math.round(100 * n / S.length)}%`).join(', ') || 'nothing tagged'}`);
    out.push('', 'Second by second (key moments):');
    const state = (t) => { const s = sampleAt(S, t); if (!s) return ''; const near = (s.mobs ?? []).filter(m => m[0] !== 'companion' && m[6] <= 4).length;
        return `[hp ${s.hp} food ${s.food} at (${s.p[0]}, ${s.p[1]}, ${s.p[2]}) holding ${s.held ?? '-'}; doing ${(s.do ?? []).join(' ') || '-'}; ${near} hostile within 4, nearest ${s.mobs?.[0] ? `${s.mobs[0][0]} ${s.mobs[0][6]}m` : '-'}]`; };
    const s0 = S[0];
    if (s0) out.push(`${fmtT(s0.t)} start ${state(s0.t)}`);
    const buckets = new Map();
    for (const e of E) { const b = Math.floor(e.t); if (!buckets.has(b)) buckets.set(b, []); buckets.get(b).push(e); }
    const lines = [];
    if (K.first_contact !== null) lines.push({ t: K.first_contact, text: `FIRST CONTACT ${state(K.first_contact)}`, prio: 3 });
    for (const [b, es] of [...buckets].sort((a, b) => a[0] - b[0])) {
        const parts = []; let prio = 0;
        const ht = es.filter(e => e.ev === 'hit_taken');
        if (ht.length) { const d = r1(ht.reduce((a, e) => a + (e.dmg ?? 0), 0)); parts.push(`took ${ht.length} hit${ht.length > 1 ? 's' : ''} (${counts(ht.map(e => kind(e.by) + (e.via ? `/${e.via}` : '')))}) -${d} hp`); prio = Math.max(prio, d >= 4 ? 2 : 1); }
        const hl = es.filter(e => e.ev === 'hit' && !e.by); if (hl.length) parts.push(`landed ${hl.length} (${counts(hl.map(e => kind(e.on)))})`);
        const bl = es.filter(e => e.ev === 'block'); if (bl.length) parts.push(`blocked ${bl.length}`);
        for (const e of es.filter(e => e.ev === 'kill')) { parts.push(`KILL ${e.who}${e.by && e.by !== 'red' ? ` (by ${kind(e.by)})` : ''}`); prio = 3; }
        for (const e of es.filter(e => e.ev === 'tactic')) { parts.push(`says "${e.say}"`); prio = Math.max(prio, 2); }
        for (const e of es.filter(e => e.ev === 'flag')) { parts.push(`${e.flag} ${e.on ? 'on' : 'off'}`); prio = Math.max(prio, 2); }
        for (const e of es.filter(e => e.ev === 'log' && /fight|hurt|wall|archer|tower|pillar|corner|retreat|escap|stopp|eat/i.test(e.text))) { parts.push(`log "${e.text}"`); prio = Math.max(prio, 1); }
        for (const e of es.filter(e => e.ev === 'golem_hit')) { parts.push(`HIT THE GOLEM`); prio = 3; }
        for (const e of es.filter(e => e.ev === 'companion_hit' && e.by === 'red')) { parts.push(`HIT THE COMPANION`); prio = 3; }
        for (const e of es.filter(e => e.ev === 'shield_broken')) { parts.push('shield knocked out'); prio = 3; }
        const sh = es.filter(e => e.ev === 'shot' || e.ev === 'near'); if (sh.length) parts.push(`${sh.length} projectile${sh.length > 1 ? 's' : ''} near (${counts(sh.map(e => e.what))})`);
        const de = es.find(e => e.ev === 'death'); if (de) { parts.push(`DIED (last hit by ${de.by ?? '?'})`); prio = 4; }
        const dm = es.find(e => e.ev === 'death_msg'); if (dm) parts.push(`"${dm.text}"`);
        if (!parts.length) continue;
        lines.push({ t: es[0].t, text: `${parts.join('; ')} ${de ? '' : state(es.at(-1).t)}`.trim(), prio });
    }
    lines.sort((a, b) => a.t - b.t);
    // too many: keep the most important, in time order
    let keep = lines;
    if (lines.length > maxLines) { const cut = [...lines].sort((a, b) => b.prio - a.prio || a.t - b.t).slice(0, maxLines); keep = lines.filter(l => cut.includes(l)); out.push(`(${lines.length - keep.length} quieter seconds left out)`); }
    for (const l of keep) out.push(`${fmtT(l.t)} ${l.text}`);
    out.push(`${fmtT(end.t ?? 0)} END: ${end.outcome}, health ${end.health_left}, kills ${end.kills}/${end.mobs}`);
    return out.join('\n');
}

// ---------------- running one ----------------
const argv = { _: [] };
function parseArgs() {
    for (let i = 2; i < process.argv.length; i++) {
        const a = process.argv[i];
        if (!a.startsWith('--')) { argv._.push(a); continue; }
        const k = a.slice(2), v = process.argv[i + 1];
        if (v === undefined || v.startsWith('--')) argv[k] = true; else { argv[k] = v; i++; }
    }
}
const opt = (k) => argv[k] === undefined || argv[k] === true ? null : String(argv[k]);
const smokeHost = () => readJSON(path.join(here, 'workers.json'), { workers: [] }).workers.find(w => w.primary && !w.disabled)?.ssh ?? fail('no primary worker: mbp-boss was retired (Talon, 2026-12-29) and the lab has no new home yet');
function rsh(cmd, { timeout = 120000, input, ok = false } = {}) {
    const full = `export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin; export ARENA_HOME="$HOME/${SMOKE.home}"; export ARENA_HEAP=${SMOKE.heap}; ${cmd}`;
    const r = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', smokeHost(), full], { encoding: 'utf8', timeout, input, maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0 && !ok) fail(`mbp-boss: ${cmd.slice(0, 80)}: ${(r.stderr || '').trim().slice(-400) || r.error || `exit ${r.status}`}`);
    return (r.stdout || '').trim();
}
const state = () => readJSON(path.join(RES, 'loop', 'state.json'), null);
/** A batch's settings: the loop's state, then results/<b>/meta.json, then batches/<b>.json. */
function settingsOf(b) {
    const S = state();
    const s = S?.batches?.[b]?.settings ?? (S?.incumbent?.id === b ? S.incumbent.settings : null) ?? readJSON(path.join(RES, b, 'meta.json'), {})?.settings ?? readJSON(path.join(here, 'batches', `${b}.json`), {})?.settings;
    if (!s) fail(`no settings for batch ${b} (loop state, results/${b}/meta.json, batches/${b}.json)`);
    return s;
}
// its own lines, its extras', and (situation groups) those of the batches it reuses (the same settings) and their extras
function linesOfBatch(b) { const S = state(), own = (x) => [x, ...(S?.batches?.[x]?.extras ?? [])]; return [...new Set([...own(b), ...(S?.batches?.[b]?.reuse ?? []).flatMap(own)])].flatMap(x => readLines(path.join(RES, x, 'trials.jsonl'))); }

async function main() {
    parseArgs();
    const t_start = Date.now();
    const trial_id = opt('trial') ?? fail('--trial is required');
    const trial = trials().find(t => t.trial_id === trial_id) ?? fail(`no trial ${trial_id} in the suite`);
    const batch = opt('batch'), settingsFile = opt('settings');
    if (!batch && !settingsFile) fail('--batch or --settings');
    let settings, line = null;
    if (settingsFile) { const d = readJSON(settingsFile, null) ?? fail(`--settings ${settingsFile}: not JSON`); settings = d.settings ?? d; }
    else settings = settingsOf(batch);
    // the seed: --seed, or --seed-set (+ --repeat), or the batch's own line for the trial (and repeat)
    const repeat = opt('repeat') !== null ? Number(opt('repeat')) : null;
    let seed = opt('seed');
    if (!seed && opt('seed-set')) seed = seedOf(opt('seed-set'), trial_id, repeat ?? 0);
    if (batch) {
        const ls = linesOfBatch(batch).filter(l => l.trial_id === trial_id && (repeat === null || l.repeat === repeat) && (!seed || l.seed === seed));
        line = ls.sort((a, b) => a.repeat - b.repeat)[0] ?? null;
        if (!seed) seed = line?.seed ?? fail(`batch ${batch} has no result for ${trial_id}${repeat !== null ? ` repeat ${repeat}` : ''}: give --seed or --seed-set`);
    }
    if (!seed) fail('--seed or --seed-set (no batch result to take it from)');
    const rep = repeat ?? line?.repeat ?? 0;
    const sides = [{ name: batch ?? path.basename(settingsFile, '.json'), settings, line }];
    const vs = opt('vs');
    if (vs) sides.push({ name: vs, settings: settingsOf(vs), line: linesOfBatch(vs).find(l => l.trial_id === trial_id && l.seed === seed) ?? null });
    const scale = Number(opt('time-scale') ?? Math.min(MAX_SCALE, line?.time_scale ?? MAX_SCALE));
    const commit = execFileSync('git', ['rev-parse', opt('commit') ?? 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    if (spawnSync('git', ['cat-file', '-e', `${commit}:src/agent/timeline.js`], { cwd: repo }).status !== 0) fail(`${commit.slice(0, 7)} has no src/agent/timeline.js (the timeline needs it)`);
    const id = opt('id') ?? `${(batch ?? 'settings').replace(/[^\w.-]/g, '_')}.${trial_id.replace(/\|/g, '_')}.r${rep}.${Date.now().toString(36)}`;
    // replays older than 3 days go (12-72 MB each)
    try { const dir = path.join(RES, 'replays'); for (const d of existsSync(dir) ? readdirSync(dir) : []) { const p = path.join(dir, d); if (Date.now() - statSync(p).mtimeMs > 3 * 86400000) rmSync(p, { recursive: true, force: true }); } } catch {}
    const local = path.join(RES, 'replays', id);

    // ---- mbp-boss: the smoke checkout, free, on this commit
    const ready = rsh(`cd ${SMOKE.dir} 2>/dev/null && [ -d node_modules ] && [ -f "$ARENA_HOME/server/server.jar" ] && [ -d "$ARENA_HOME/tools/node_modules/playwright-core" ] && [ -d "$ARENA_HOME/browsers" ] && echo ready || echo missing`);
    if (ready !== 'ready') fail(`~/${SMOKE.dir} is not set up on mbp-boss (checkout + node_modules + server + tools/playwright-core + browsers)`);
    if (rsh(`[ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo busy || echo free`) === 'busy') fail('the smoke checkout is busy (a smoke or another replay is running on mbp-boss): try again in a few minutes');
    mkdirSync(local, { recursive: true });
    execFileSync('git', ['push', '-q', '-f', `${smokeHost()}:${SMOKE.dir}`, `${commit}:refs/heads/lab-replay`], { cwd: repo, stdio: 'pipe' });
    rsh(`cd ${SMOKE.dir} && git checkout -q -- tests/arena/harness.lock 2>/dev/null; git checkout -q --detach ${commit}`);
    const runs = sides.map((s, i) => {
        const rid = `replay-${id}${i ? '-vs' : ''}`.replace(/[^\w.-]/g, '_');
        const rel = `tests/arena/results/${rid}`;
        rsh(`mkdir -p ${SMOKE.dir}/${rel} && cat > ${SMOKE.dir}/${rel}/settings.json`, { input: JSON.stringify({ batch: rid, note: `lab replay of ${s.name}`, settings: s.settings, _meta: { loop: 'lab-replay', kind: 'test' } }, null, 1) });
        rsh(`cat > ${SMOKE.dir}/${rel}/plan.json`, { input: JSON.stringify([{ ...trial, repeat: rep, seed }]) });
        const env = `RED_BATCH_SETTINGS="$PWD/${rel}/settings.json" ARENA_VIDEOS="$PWD/${rel}"` + (scale !== 1 ? ` RED_TIME_SCALE=${scale} RED_TIME_EPOCH=$(date +%s000) NODE_OPTIONS="--import $PWD/tests/arena/timescale.mjs"` : '');
        const cmd = `${env} ${NODE} "$PWD/tests/arena/run.js" --plan ${rel}/plan.json --batch ${rid} --slot ${SMOKE.slots[i]} --name ${rid} --out ${rel}/trials.jsonl --timeline ${rel}/timeline.jsonl --record all --video-label ${i ? 'vs' : 'a'} > ${rel}/runner.log 2>&1`;
        return { ...s, rid, rel, cmd, slot: SMOKE.slots[i] };
    });
    let startErr = null, timedOut = false;
    try {
        rsh(`cd ${SMOKE.dir} && (tests/arena/server.sh status | grep -q '^running' || tests/arena/server.sh start > ${runs[0].rel}/server-start.log 2>&1) && ` +
            `(nohup sh -c '${runs.map(r => `${r.cmd.replace(/'/g, `'\\''`)} &`).join(' ')} wait' > /dev/null 2>&1 & echo $! > "$ARENA_HOME/loop-bulk.pid") && echo started`, { timeout: 200000 });
        const deadline = Date.now() + 12 * 60000;
        while (true) {
            await new Promise(r => setTimeout(r, 5000));
            if (rsh(`[ -f "$ARENA_HOME/loop-bulk.pid" ] && kill -0 $(cat "$ARENA_HOME/loop-bulk.pid") 2>/dev/null && echo yes || echo no`, { ok: true, timeout: 30000 }) === 'no') break;
            if (Date.now() > deadline) { timedOut = true; break; }
        }
    } catch (e) { startErr = e.message; }
    // ---- back to the Mini
    const result = { ok: false, id, dir: local, trial_id, seed, repeat: rep, time_scale: scale, commit: commit.slice(0, 10), batch: batch ?? null, settings_file: settingsFile ?? null, original: line ? pick(line) : null, sides: [] };
    for (const [i, r] of runs.entries()) {
        const sub = i ? path.join(local, 'vs') : local; mkdirSync(sub, { recursive: true });
        const pull = (f, to) => spawnSync('scp', ['-q', '-o', 'BatchMode=yes', `${smokeHost()}:${SMOKE.dir}/${r.rel}/${f}`, to], { timeout: 180000 }).status === 0;
        const side = { name: r.name, slot: r.slot, dir: sub };
        if (pull('timeline.jsonl', path.join(sub, 'timeline.jsonl'))) side.timeline = path.join(sub, 'timeline.jsonl');
        pull('trials.jsonl', path.join(sub, 'trial.json'));
        const tline = readLines(path.join(sub, 'trial.json'))[0] ?? null;
        if (tline) writeFileSync(path.join(sub, 'trial.json'), JSON.stringify(tline, null, 1) + '\n');
        side.trial_line = tline ? pick(tline) : null;
        const vfile = tline?.video?.file;
        if (vfile && pull(path.basename(vfile), path.join(sub, 'fight.mp4'))) side.video = path.join(sub, 'fight.mp4');
        if (!tline) side.runner_log_tail = rsh(`tail -15 ${SMOKE.dir}/${r.rel}/runner.log 2>/dev/null; tail -5 ${SMOKE.dir}/${r.rel}/agent.log 2>/dev/null`, { ok: true }).split('\n');
        if (side.timeline) {
            const tl = parseTimeline(readFileSync(side.timeline, 'utf8').split('\n').filter(Boolean));
            const text = `${i ? `(--vs) ${r.name}` : r.name}: replay ${id}\n` + summarize(tl);
            writeFileSync(path.join(sub, 'summary.txt'), text + '\n');
            side.summary_file = path.join(sub, 'summary.txt'); side.summary = text;
            const K = keyMoments(tl);
            side.frames = side.video ? frames(side.video, tl, K.frames, sub) : [];
            side.timeline_lines = tl.samples.length + tl.events.length + 2;
        }
        result.sides.push(side);
    }
    rsh(`cd ${SMOKE.dir} && ARENA_HOME="$ARENA_HOME" tests/arena/worker-clean.sh >/dev/null 2>&1${argv['keep-raw'] ? '' : `; ${runs.map(r => `rm -rf ${r.rel}/raw ${r.rel}/profiles ${r.rel}/*.mp4`).join('; ')}`}`, { ok: true, timeout: 120000 });
    result.minutes = +((Date.now() - t_start) / 60000).toFixed(1);
    result.start_error = startErr; result.timed_out = timedOut;
    const o = result.original?.outcome, n = result.sides[0]?.trial_line?.outcome;
    if (o && n && o !== n) result.note = `the replay ${n === 'died' ? 'died' : `ended ${n}`} where the original ${o === 'died' ? 'died' : `ended ${o}`}: a fight is not deterministic (the mobs' AI, the machine, the time scale ${scale} vs ${result.original.time_scale}); replay again or try --repeat / --time-scale ${result.original.time_scale}`;
    result.ok = !startErr && !timedOut && result.sides.every(s => s.timeline && s.video && s.frames?.length);
    const a = result.sides[0] ?? {};
    Object.assign(result, { summary: a.summary ?? null, timeline: a.timeline ?? null, frames: a.frames ?? [], video: a.video ?? null, vs: result.sides[1] ? { batch: vs, summary: result.sides[1].summary, timeline: result.sides[1].timeline, frames: result.sides[1].frames, video: result.sides[1].video } : undefined });
    writeFileSync(path.join(local, 'replay.json'), JSON.stringify(result, null, 1) + '\n');
    return result;
}
const pick = (l) => ({ outcome: l.outcome, duration: l.duration, kills: l.kills, mobs: l.mobs, health_left: l.health_left, lowest_health: l.lowest_health, damage_taken: l.damage_taken, death_cause: l.death_cause, hits_taken_by: l.hits_taken_by, worker: l.worker, time_scale: l.time_scale, commit: l.commit });

/** Still frames from the MP4 at game times: the recording's map (game s -> raw ms), its cut and speed give the MP4 time. */
function frames(video, tl, moments, dir) {
    const V = tl.end.video; if (!V?.map?.length) return [];
    const map = V.map;
    const rawAt = (t) => { if (t <= map[0][0]) return map[0][1] - (map[0][0] - t) * 1000 / (tl.head.time_scale || 1);
        for (let i = 1; i < map.length; i++) if (t <= map[i][0]) { const [t0, r0] = map[i - 1], [t1, rr] = map[i]; return r0 + (rr - r0) * (t1 > t0 ? (t - t0) / (t1 - t0) : 0); }
        const [tl0, rl] = map.at(-1); return rl + (t - tl0) * 1000 / (tl.head.time_scale || 1); };
    const dur = Number(spawnSync(FFMPEG.replace(/ffmpeg$/, 'ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video], { encoding: 'utf8' }).stdout.trim()) || 1e9;
    const out = [];
    moments.forEach((m, i) => {
        const vt = Math.max(0, Math.min(dur - 0.05, (rawAt(m.t) - V.from_ms) / 1000 / (V.speed || 1)));
        const f = path.join(dir, `frame-${i + 1}-${m.label}-t${m.t}.png`);
        const r = spawnSync(FFMPEG, ['-y', '-loglevel', 'error', '-ss', vt.toFixed(2), '-i', video, '-frames:v', '1', f], { encoding: 'utf8' });
        if (r.status === 0 && existsSync(f)) out.push({ t: m.t, label: m.label, file: f, video_s: +vt.toFixed(2) });
    });
    return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try { process.stdout.write(JSON.stringify(await main()) + '\n'); }
    catch (e) { process.stdout.write(JSON.stringify({ error: e instanceof ReplayError ? e.message : `${e.message}` }) + '\n'); process.exit(1); }
}
