#!/usr/bin/env node
// The combat arena: puts RED (this checkout's fighting code, no language model) in a walled arena with a gear
// tier and a scenario's mobs, and scores the fight from the server's side. See README.md.
//
//   node tests/arena/run.js --scenarios horde10 --tiers iron --repeats 3
//   node tests/arena/run.js --suite core --repeats 3 --name baseline --record first
//   node tests/arena/run.js --slot 2 --shard 2/6 --scenarios horde10 --tiers iron --envs open,forest --out x.jsonl
//
// It needs the arena server running (tests/arena/server.sh start). It never starts or stops the server itself.
// --slot k (1..8) runs its own arena 120 blocks east per slot, with its own bot (RED<k>), watcher (Cam<k>) and
// MindServer port, so several runners fight at once on one server: tests/arena/bulk.js starts them.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { mkdirSync, writeFileSync, appendFileSync, existsSync, readFileSync } from 'fs';
import path from 'path';
import { Rcon } from '../challenges/lib/rcon.js';
import { CONFIG, ARENA } from './config.js';
import { SCENARIOS, SUITES, TIERS, TIER_ORDER, rng, mobNbt } from './scenarios.js';
import { Agent } from './agent.js';
import { Observer } from './observer.js';
import { Recorder, toMp4 } from './recorder.js';
import { summarize } from './summary.js';
import { ENVIRONMENTS, ENV_ORDER, settle } from './environments.js';
import { execSync } from 'child_process';
import { Companion } from './companion.js';
import { SUITE } from './suite.js';

const argv = yargs(hideBin(process.argv))
    .option('suite', { type: 'string', describe: `a set of scenarios and tiers: ${Object.keys(SUITES).join(', ')}` })
    .option('scenarios', { type: 'string', describe: `comma list: ${Object.keys(SCENARIOS).join(', ')}` })
    .option('tiers', { type: 'string', describe: `comma list: ${TIER_ORDER.join(', ')}` })
    .option('repeats', { type: 'number', default: 3 })
    .option('name', { type: 'string', describe: 'results go in results/<name>/ (default: a timestamp)' })
    .option('record', { type: 'string', describe: 'record MP4s: "first" (first repeat of each scenario x tier), "all", or a comma list of scenarios (first repeat)' })
    .option('video-label', { type: 'string', default: '', describe: 'added to the video file names' })
    .option('envs', { type: 'string', default: 'open', describe: `comma list: ${ENV_ORDER.join(', ')}` })
    .option('slot', { type: 'number', default: 0, describe: 'which parallel arena (0 = the original one at 0,0 with RED)' })
    .option('shard', { type: 'string', describe: 'k/N: run only every Nth fight of the plan, from the kth' })
    .option('out', { type: 'string', describe: 'also append every result to this JSONL (shared by parallel runners)' })
    .option('max-time', { type: 'number', describe: 'cap on a fight in seconds (bulk runs: a timeout is a fight that tells little)' })
    .option('picker', { type: 'string', describe: 'RED_TARGET_PICKER for the bot: nearest (old) or score' })
    .option('label', { type: 'string', default: '', describe: 'a variant label stored with each result' })
    .option('note', { type: 'string', describe: 'plain-English line for meta.json: what this batch tests (shown on the dashboard)' })
    .option('plan', { type: 'string', describe: '(climb) a plan file from bulk.js: [{trial_id, scenario, tier, env, blocks, companion, seed, repeat}]; results as trials.jsonl lines' })
    .option('batch', { type: 'string', describe: '(climb) the batch name written into each trial line' })
    .option('timeline', { type: 'string', describe: '(lab replay) append a fight timeline (JSON lines: RED every 0.5 s of game time, mobs within 24, hits, kills, tactics) to this file; off by default' })
    .strict().parse();

// (phase 2b) the runner's waits (reset, kit, death message, the 250 ms poll) are on the real clock under a time
// scale; only the fight's own cap (SUITE.time_limit_s: 5 minutes) is game time (Date.now, on the server's ticks)
const sleep = (ms) => (globalThis.__redClock?.realSleep ?? ((t) => new Promise(r => setTimeout(r, t))))(ms);
const round1 = (v) => Math.round(v * 10) / 10;
const suite = argv.suite ? SUITES[argv.suite] : null;
if (argv.suite && !suite) throw new Error(`no suite ${argv.suite}`);
const PLAN = argv.plan ? JSON.parse(readFileSync(argv.plan, 'utf8')) : null;
const scenario_names = PLAN ? [...new Set(PLAN.map(p => p.scenario))] : argv.scenarios ? argv.scenarios.split(',') : suite?.scenarios;
const tier_names = PLAN ? [...new Set(PLAN.map(p => p.tier))] : argv.tiers ? argv.tiers.split(',') : suite?.tiers ?? TIER_ORDER;
if (!scenario_names) throw new Error('give --suite or --scenarios');
for (const s of scenario_names) if (!SCENARIOS[s]) throw new Error(`no scenario ${s}`);
for (const t of tier_names) if (!TIERS[t]) throw new Error(`no tier ${t}`);

const SLOT = argv.slot;
if (SLOT) {
    CONFIG.bot_name = `RED${SLOT}`;
    CONFIG.cam_name = `Cam${SLOT}`;
    CONFIG.mindserver_port = 8130 + SLOT;
    CONFIG.viewer_port = 3017 + SLOT;
    CONFIG.pgid_file = `agent${SLOT}.pgid`;
}
if (argv.picker) process.env.RED_TARGET_PICKER = argv.picker; // the bot's process inherits it
const env_names = PLAN ? [...new Set(PLAN.map(p => p.env))] : argv.envs.split(',');
for (const e of env_names) if (!ENVIRONMENTS[e]) throw new Error(`no environment ${e}`);
const git = (cmd) => { try { return execSync(`git ${cmd}`, { cwd: path.join(path.dirname(new URL(import.meta.url).pathname), '../..') }).toString().trim(); } catch { return ''; } };
const COMMIT = git('rev-parse --short HEAD') + (git('status --porcelain -- src') ? '+dirty' : '');
const name = argv.name ?? new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
const out_dir = path.join(CONFIG.results_dir, name);
mkdirSync(out_dir, { recursive: true });
// (r4) a bulk runner keeps its results only in the shared --out JSONL (and resumes from it), so the dashboard,
// which reads every *.jsonl in a batch folder, counts each fight once
const runs_file = argv.out ? path.resolve(argv.out) : path.join(out_dir, 'runs.jsonl');
const done_runs = existsSync(runs_file) ? readFileSync(runs_file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

const R = CONFIG.bot_name;
const Y = ARENA.y, H = ARENA.half;
const CX = SLOT * 120, CZ = 0; // the arena's centre
const LOBBY = [CX + ARENA.lobby[0], ARENA.lobby[1], CZ + ARENA.lobby[2]];
const rcon = new Rcon(CONFIG.host, CONFIG.rcon_port, CONFIG.rcon_password);
await rcon.connect();
const run = (cmd) => rcon.run(cmd);
const num = (reply) => { const m = String(reply).match(/(-?\d+(?:\.\d+)?)[a-z]?\s*$/i); return m ? Number(m[1]) : null; };
const score = async (objective, who = R) => Number((await run(`scoreboard players get ${who} ${objective}`)).match(/has (-?\d+)/)?.[1] ?? 0);
// (climb) the companion player: a scripted bot, TalonSim<k> (companion.js), in the fights whose trial has one
const C = `TalonSim${SLOT}`;
const uuidOf = async (who) => (await run(`data get entity ${who} UUID`)).match(/\[I;\s*(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\]/)?.slice(1).join(',');
/** A death message without the player's name, lower case: 'shot by skeleton', 'slain by zombie', 'blown up by creeper'. */
export function normalizeCause(msg, who) {
    if (!msg) return null;
    let s = msg.startsWith(who + ' ') ? msg.slice(who.length + 1) : msg;
    s = s.replace(/^was /, '').replace(/ (using|whilst|while) .*$/, '').replace(/\bRED\d*\b/g, 'red').replace(/\bTalonSim\d*\b/g, 'companion');
    return s.toLowerCase().trim();
}
// null when the reply is not a count (an RCON hiccup): read as 0 it ended fights as "cleared" with every mob alive
const count = async (selector) => {
    const reply = String(await run(`execute if entity ${selector}`));
    const m = reply.match(/count: (\d+)/i);
    return m ? Number(m[1]) : /test failed/i.test(reply) ? 0 : null;
};
const box = `x=${CX - H - 3},y=${Y - 4},z=${CZ - H - 3},dx=${2 * H + 6},dy=48,dz=${2 * H + 6}`;
// Entity leak (2026-12-25): a wither that followed RED out of the box (to the lobby, or up) outlived the box kill and,
// persistent, roamed into the other arenas (0.9% of fights since 2026-12-22 died to "a skull from wither"). Every mob
// carries its slot's tag; clearArena() kills this slot's mobs wherever they are, everything not a player in this
// slot's zone (half way to the next arena, 120 blocks on: strays, skulls, fireballs, arrows from any slot), and any
// arena mob from before the tags. At startup, at each fight's start and end, and on shutdown.
const OWN = `arena_s${SLOT}`;
const roam = `x=${CX - 45},y=-64,z=${CZ - 45},dx=90,dy=384,dz=90`; // (2026-12-30) past this a mob has escaped (14 blocks inside the zone's edge)
const zone = `x=${CX - 59},y=-64,z=${CZ - 59},dx=118,dy=384,dz=118`;
// outside every arena's zone (arenas sit on z = 0, x = 120k): north, south and west of them all. Strays end up there
// (2026-12-25 on mbp-boss: 16 withers at z +112..+130 and -176, 5,488 wither skulls, 93 ghasts)
const OUTSIDE = ['x=-2000,y=-64,z=60,dx=12000,dy=384,dz=2000', 'x=-2000,y=-64,z=-2060,dx=12000,dy=384,dz=2000', 'x=-2000,y=-64,z=-59,dx=1940,dy=384,dz=118'];
const tagged = (nbt) => nbt.replace(/Tags:\[/, `Tags:["${OWN}","arena_slot",`);
async function clearArena() {
    await run(`kill @e[type=!player,${box}]`);
    await run(`kill @e[tag=${OWN}]`);
    await run(`kill @e[type=!player,${zone}]`);
    await run('kill @e[tag=arena_mob,tag=!arena_slot]');
    await run('kill @e[tag=arena_golem,tag=!arena_slot]');
    for (const band of OUTSIDE) await run(`kill @e[type=!player,${band}]`);
}

// ---- the world, once -------------------------------------------------------------------------------------------
const GAMERULES = [['spawn_mobs', 'doMobSpawning', false], ['advance_time', 'doDaylightCycle', false], ['advance_weather', 'doWeatherCycle', false],
    ['immediate_respawn', 'doImmediateRespawn', true], ['keep_inventory', 'keepInventory', true], ['mob_griefing', 'mobGriefing', true],
    ['spawn_phantoms', 'doInsomnia', false], ['spawn_patrols', 'doPatrolSpawning', false], ['spawn_wandering_traders', 'doTraderSpawning', false],
    ['natural_health_regeneration', 'naturalRegeneration', true], ['show_death_messages', 'showDeathMessages', true]];
// (r4) a scaled clock (tests/arena/timescale.mjs, preloaded when RED_TIME_SCALE is set): the server ticks as fast
const TIME_SCALE = Number(process.env.RED_TIME_SCALE || 1);
console.log(`tick rate: ${await run(`tick rate ${20 * TIME_SCALE}`)}`);
for (const [rule, old, value] of GAMERULES) {
    const reply = await run(`gamerule ${rule} ${value}`);
    if (/^(Unknown|Incorrect)/.test(reply)) await run(`gamerule ${old} ${value}`);
}
await run('difficulty hard');
await run('time set midnight'); // the undead do not burn, as at night in play
await run('weather clear');
for (const [obj, crit] of [['ar_deaths', 'deathCount'], ['ar_dmg', 'minecraft.custom:minecraft.damage_taken'], ['ar_blocked', 'minecraft.custom:minecraft.damage_blocked_by_shield'],
    ['ar_kills', 'totalKillCount'], ['ar_golemkill', 'minecraft.killed:minecraft.iron_golem'], ['ar_dealt', 'minecraft.custom:minecraft.damage_dealt']])
    await run(`scoreboard objectives add ${obj} ${crit}`);

async function buildArena(env_name = 'open', random = rng('open')) {
    const x0 = CX - H - 1, x1 = CX + H + 1, z0 = CZ - H - 1, z1 = CZ + H + 1;
    await run(`fill ${x0} ${Y - 3} ${z0} ${x1} ${Y - 2} ${z1} dirt`); // under a lake or a crater
    await run(`fill ${x0} ${Y - 1} ${z0} ${x1} ${Y - 1} ${z1} polished_andesite`);
    await run(`fill ${x0} ${Y} ${z0} ${x1} ${Y + 14} ${z1} air`);
    const terrain = await ENVIRONMENTS[env_name].build(run, { cx: CX, cz: CZ, Y, H, random });
    const W = (terrain.wall ?? ARENA.wall_height) - 1;
    await run(`fill ${x0} ${Y} ${z0} ${x1} ${Y + W} ${z0} stone_bricks`);
    await run(`fill ${x0} ${Y} ${z1} ${x1} ${Y + W} ${z1} stone_bricks`);
    await run(`fill ${x0} ${Y} ${z0} ${x0} ${Y + W} ${z1} stone_bricks`);
    await run(`fill ${x1} ${Y} ${z0} ${x1} ${Y + W} ${z1} stone_bricks`);
    return terrain;
}

// ---- RED, and the camera ---------------------------------------------------------------------------------------
// (r4) the bot appends one line per swing here (skills.noteSwing): time, yaw, target; turn angles are read back per fight
process.env.RED_SWING_LOG = path.join(out_dir, 'swings.log');
const agent = new Agent(out_dir);
function swingStats(t0, t1) {
    let lines = [];
    try { lines = readFileSync(process.env.RED_SWING_LOG, 'utf8').split('\n').filter(Boolean).map(l => l.split(' ').map(Number)).filter(([t]) => t >= t0 && t <= t1); } catch { return { swings: 0, mean_turn_deg: null }; }
    let sum = 0, n = 0;
    for (let i = 1; i < lines.length; i++) {
        if (lines[i][0] - lines[i - 1][0] > 2000) continue; // a new engagement, not a turn between two blows
        let d = Math.abs(lines[i][1] - lines[i - 1][1]) % (2 * Math.PI); if (d > Math.PI) d = 2 * Math.PI - d;
        sum += d; n++;
    }
    return { swings: lines.length, mean_turn_deg: n ? Math.round(sum / n * 180 / Math.PI) : null };
}
const observer = new Observer();
// (lab replay) --timeline: RED's process writes its side (src/agent/timeline.js) to RED_TIMELINE_LOG; each fight's
// lines are cut out of it by the server's world age and written, arena-relative, to the --timeline file
const TIMELINE_RAW = argv.timeline ? path.join(out_dir, 'red-timeline.raw.jsonl') : null;
if (TIMELINE_RAW) { process.env.RED_TIMELINE_LOG = TIMELINE_RAW; writeFileSync(TIMELINE_RAW, ''); }
const realNow = () => (globalThis.__redClock?.realNow ?? Date.now)();
let stopping = false;
async function shutdown(code) {
    if (stopping) return;
    stopping = true;
    try { await clearArena(); } catch { /* server gone */ }
    try { await agent.stop(); } catch { /* */ }
    try { await companion?.stop(); } catch { /* not made yet */ }
    try { await observer.stop(); } catch { /* */ }
    try { rcon.close(); } catch { /* */ }
    process.exit(code);
}
process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));
process.on('unhandledRejection', (err) => { console.error(err); shutdown(1); }); // (phase 2b) never leave the bot behind

await clearArena();
await buildArena();
if (!SLOT) await run(`setworldspawn ${ARENA.lobby.join(' ')}`);
await run(`forceload add ${CX - H - 2} ${CZ - H - 2} ${CX + H + 2} ${CZ + H + 2}`).catch(() => {});
console.log(`Starting ${R} (mock model, live modes) and ${CONFIG.cam_name}...`);
// (phase 2b) a start that fails stops what it started (it used to leave main.js holding the MindServer port)
try { await agent.start(); await observer.start(); } catch (err) { console.error(err); await shutdown(1); }
let obs_age = null; // (lab replay) the world age the watcher last heard, and when
if (TIMELINE_RAW) observer.bot._client.on('update_time', (p) => { const a = Number(p.age ?? p.worldAge); if (Number.isFinite(a)) obs_age = { age: a, at: Date.now() }; });
const ageNow = () => obs_age ? obs_age.age + (Date.now() - obs_age.at) / 50 : null;
const rawSize = () => { try { return readFileSync(TIMELINE_RAW).length; } catch { return 0; } };
/** (lab replay) RED's latest sample in the raw timeline, read from `from` (bytes) on: for the video's caption. */
function lastRedSample(from) {
    try { const b = readFileSync(TIMELINE_RAW); const ls = b.subarray(Math.max(from, b.length - 4000)).toString('utf8').split('\n').reverse();
        for (const l of ls) { if (!l.startsWith('{"age"')) continue; try { const o = JSON.parse(l); if (o.k === 's') return o; } catch { /* a part line */ } } } catch { /* */ }
    return null;
}
/** (lab replay) One fight's timeline: RED's raw lines between two byte offsets, times from the fight's start (s, game),
 * positions from the arena's centre. */
function fightTimeline(from, to, age0, head, tail) {
    const raw = readFileSync(TIMELINE_RAW).subarray(from, to).toString('utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const t0 = raw.find(l => l.age !== null)?.t ?? null; // with no world age heard, from the first line
    const rel = (l) => l.age !== null && age0 !== null ? round1((l.age - age0) / 20) : round1((l.t - (t0 ?? l.t)) / 1000);
    const P = (p) => [round1(p[0] - CX), round1(p[1] - Y), round1(p[2] - CZ)];
    const out = [JSON.stringify(head)];
    const died = raw.find(l => l.ev === 'death'), cut = died ? rel(died) + 0.3 : Infinity; // after his death: the respawn outside, not the fight
    for (const l of raw) {
        const { age, t, k, ...rest } = l, tt = rel(l);
        if (tt < -1 || (tt > cut && l.ev !== 'death_msg')) continue;
        if (k === 's') out.push(JSON.stringify({ k, t: tt, ...rest, p: P(rest.p), mobs: rest.mobs.map(m => [m[0], m[1], ...P(m.slice(2, 5)), m[5], m[6]]) }));
        else out.push(JSON.stringify({ k, t: tt, ...rest, ...(rest.at ? { at: P(rest.at) } : {}) }));
    }
    out.push(JSON.stringify(tail));
    return out;
}
const companion = PLAN?.some(p => p.companion !== 'none') ? new Companion({ host: CONFIG.host, port: CONFIG.port, username: C }) : null;
if (companion) { try { await companion.start(); } catch (err) { console.error(err); await shutdown(1); } observer.companion = C; }
const parkCompanion = async () => { if (!companion) return; companion.end(); await run(`gamemode spectator ${C}`); await run(`tp ${C} ${LOBBY[0]} ${LOBBY[1] + 30} ${LOBBY[2]}`); };
await parkCompanion();
await run(`gamemode spectator ${CONFIG.cam_name}`);
await run(`tp ${CONFIG.cam_name} ${CX} ${Y + 22} ${CZ}`);
const red_uuid = (await run(`data get entity ${R} UUID`)).match(/\[I;\s*(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\]/)?.slice(1).join(',');

const wantsVideo = (scenario, repeat) => {
    if (!argv.record || repeat !== 0) return argv.record === 'all';
    if (argv.record === 'first' || argv.record === 'all') return true;
    return argv.record.split(',').includes(scenario);
};
let viewer_started = false;

async function resetRed(kit) {
    await agent.command('stop');
    await run(`gamemode survival ${R}`);
    await run(`spawnpoint ${R} ${LOBBY.join(' ')}`);
    await run(`effect give ${R} minecraft:resistance 10 255 true`);
    for (let i = 0; i < 8; i++) { if (/Teleported/i.test(await run(`tp ${R} ${CX + 0.5} ${Y} ${CZ + 0.5} 0 0`))) break; await sleep(750); }
    await run(`clear ${R}`);
    for (const [item, n, slot] of kit) await run(slot ? `item replace entity ${R} ${slot} with ${item} ${n}` : `give ${R} ${item} ${n}`);
    await run(`effect give ${R} minecraft:instant_health 1 20 true`);
    await run(`effect give ${R} minecraft:saturation 1 20 true`);
    await sleep(2500); // his client catches up with the place and the kit
    await run(`effect clear ${R}`);
    await run(`extinguish ${R}`).catch(() => {});
    for (const obj of ['ar_deaths', 'ar_dmg', 'ar_blocked', 'ar_kills', 'ar_golemkill', 'ar_dealt']) await run(`scoreboard players set ${R} ${obj} 0`);
}

async function runOne(scenario_name, tier_name, repeat, env_name = 'open', trial = null) {
    const scenario = SCENARIOS[scenario_name], tier = TIERS[tier_name], env = ENVIRONMENTS[env_name];
    // (climb) a trial carries its own seed (fresh per batch, or the exam set) and the suite's fixed time limit
    const seed = trial ? trial.seed : `${scenario_name}:${repeat}`; // the same places for every tier and every version of the code
    const timeout = trial ? SUITE.time_limit_s : Math.min(scenario.timeout, argv['max-time'] ?? Infinity);
    const record = wantsVideo(scenario_name, repeat);
    if (!agent.inGame() && !await agent.waitInGame(60)) throw new Error(`${R} is not in the game. See ${agent.log_path}`);

    await clearArena();
    const terrain = await buildArena(env_name, rng(trial ? `${env_name}:${seed}` : `${env_name}:${repeat}`));
    await run(`tp ${CONFIG.cam_name} ${CX} ${Y + 22} ${CZ}`);
    let recorder = null, cam_timer = null;
    const video_map = []; // (lab replay) [game s since the fight's start, ms into the raw recording]
    if (record) {
        if (!viewer_started) { await observer.startViewer(); viewer_started = true; }
        recorder = new Recorder();
        await recorder.start(out_dir);
        await recorder.title(`RED vs ${scenario.title}\nGear: ${tier.title}`);
        await recorder.stats('setting up...');
        const cam_t0 = Date.now();
        cam_timer = setInterval(() => observer.moveCamera({ x: CX + 0.5, y: Y + 1, z: CZ + 0.5 }, (Date.now() - cam_t0) / 1000, H), 66);
    }
    // (climb) building blocks are a dimension of their own: 64 cobblestone, or none at all
    const kit = trial ? [...tier.kit.filter(([item]) => item !== 'cobblestone'), ...(trial.blocks ? [['cobblestone', 64, 'hotbar.7']] : []), ...(scenario.kit_extra ?? [])]
        : [...tier.kit, ...(scenario.kit_extra ?? []), ...(env.kit_extra ?? [])];
    await resetRed(kit);
    await run(`kill @e[type=item,${box}]`);

    const random = rng(seed);
    const mobs = scenario.mobs(random);
    const taken = [];
    const level = trial?.companion ?? 'none';
    let comp_uuid = null;
    if (level !== 'none' && companion) { // beside RED's start, in a 1-wide hole 2 deep when hiding
        const spot = settle(terrain, [-2, -4], []); taken.push(spot.at);
        const X = CX + spot.at[0], Z = CZ + spot.at[1], Yc = Y + spot.dy - (level === 'hiding' ? 2 : 0);
        if (level === 'hiding') await run(`fill ${X} ${Yc} ${Z} ${X} ${Y + spot.dy - 1} ${Z} air`);
        await run(`gamemode survival ${C}`); await run(`spawnpoint ${C} ${LOBBY.join(' ')}`);
        await run(`tp ${C} ${X + 0.5} ${Yc} ${Z + 0.5}`); await run(`clear ${C}`);
        const ckit = level === 'hiding' ? [] : kit.filter(([item]) => !/cobblestone|bow|arrow/.test(item));
        for (const [item, n, slot] of ckit) await run(`item replace entity ${C} ${slot} with ${item} ${n}`);
        await run(`effect give ${C} minecraft:instant_health 1 20 true`); await run(`effect give ${C} minecraft:saturation 1 20 true`);
        await sleep(1200); await run(`effect clear ${C}`);
        for (const obj of ['ar_deaths', 'ar_dmg', 'ar_blocked', 'ar_kills']) await run(`scoreboard players set ${C} ${obj} 0`);
        comp_uuid = await uuidOf(C);
        companion.begin(level);
    }
    let provoked = 0;
    for (const mob of mobs) {
        let nbt = tagged(mobNbt(mob));
        if (mob.provoke && red_uuid) nbt = nbt.replace(/}$/, `,angry_at:[I;${comp_uuid && level !== 'hiding' && provoked++ % 2 === 1 ? comp_uuid : red_uuid}],AngerTime:2400}`); // (climb) every other one at the companion
        const spot = settle(terrain, mob.at, taken); // the terrain's own place for it: out of trunks, water and rock
        taken.push(spot.at);
        const reply = await run(`summon ${mob.type} ${CX + spot.at[0] + 0.5} ${Y + (mob.dy ?? 0) + spot.dy} ${CZ + spot.at[1] + 0.5} ${nbt}`);
        if (!/Summoned/i.test(reply)) console.log(`  summon ${mob.type} failed: ${reply}`);
    }
    if (scenario.golem) { const g = settle(terrain, [3, 1], taken); await run(`summon iron_golem ${CX + g.at[0] + 0.5} ${Y + g.dy} ${CZ + g.at[1] + 0.5} {Tags:["${OWN}","arena_slot","arena_golem"],PlayerCreated:1b,PersistenceRequired:1b}`); }
    const total = mobs.length;
    // (2026-12-26) the fight's clock starts once the mobs are in the world: up to 10 s (real) for every one to show up,
    // so the first polls never read "0 left" before they have loaded (ghast: 17.6% of fights invalid at 2-5 s)
    // (2026-12-30) counted by this slot's tag, not inside the arena box: a wither that flew over the wall was read as
    // "0 left" and the fight as cleared, with the wither alive (1.21.11 also renamed AngryAt to angry_at, above)
    let summoned = await count(`@e[tag=arena_mob,tag=${OWN}]`);
    for (const w0 = realNow(); (summoned ?? 0) < total && realNow() - w0 < 10000;) { await sleep(250); summoned = await count(`@e[tag=arena_mob,tag=${OWN}]`); }
    observer.begin();
    const t0 = Date.now();
    const fight_start_ms = recorder?.now();
    const tl_from = TIMELINE_RAW ? rawSize() : 0, age0 = TIMELINE_RAW ? ageNow() : null;

    let outcome = 'timeout', health = 20, min_health = 20, left = total, deaths = 0, kills = 0, early_zero = null, invalid_why = null;
    let outside_since = null, left_before = total, kills_before = 0; // the escape check, below
    while (true) {
        await sleep(250);
        const elapsed = (Date.now() - t0) / 1000;
        deaths = await score('ar_deaths');
        const n = await count(`@e[tag=arena_mob,tag=${OWN}]`);
        if (n !== null) left = n;
        if (deaths > 0) { outcome = 'died'; health = 0; min_health = 0; break; }
        // (2026-12-30, Critic) a mob near the edge of this slot's zone may be killed by another slot's clearArena() (or unload),
        // which read as "cleared". The fight is invalid (fought again) when a mob stays outside for 2 s (an enderman's blink
        // out and back is no escape), or when one vanishes with a mob outside at the last poll and no kill of RED's to show
        if (outside_since !== null && left < left_before && (await score('ar_kills')) <= kills_before) { outcome = 'invalid'; invalid_why = 'mob_escaped'; break; }
        if (left > 0) {
            const inside = await count(`@e[tag=arena_mob,tag=${OWN},${roam}]`), all = await count(`@e[tag=arena_mob,tag=${OWN}]`);
            if (inside !== null && all !== null) {
                if (inside < all) { outside_since ??= Date.now(); kills_before = await score('ar_kills'); } else outside_since = null;
                if (outside_since !== null && Date.now() - outside_since >= 2000) { outcome = 'invalid'; invalid_why = 'mob_escaped'; break; }
            }
        }
        left_before = left;
        const h = num(await run(`data get entity ${R} Health`));
        if (h !== null) { health = h; min_health = Math.min(min_health, h); }
        if (recorder) {
            const vnow = recorder.now(); // (lab replay) where in the recording this moment is, taken with `elapsed`
            kills = await score('ar_kills');
            const red = TIMELINE_RAW ? lastRedSample(tl_from) : null; // (lab replay) what he is doing, in the caption
            const doing = red ? `\n${(red.do ?? []).join(' ') || '-'}` : '';
            await recorder.stats(`t ${TIMELINE_RAW ? elapsed.toFixed(1).padStart(5) : elapsed.toFixed(0).padStart(3)}s   RED health ${health.toFixed(1).padStart(4)}/20   mobs left ${left}/${total}   kills ${kills}${doing}`);
            video_map.push([round1(TIMELINE_RAW && age0 !== null ? (ageNow() - age0) / 20 : elapsed), vnow]); // (on the server's ticks, as the timeline)
        }
        if (left === 0) {
            // cleared only with the kills to show for it, or the mobs seen going one by one: never all at once
            // in the first seconds with nothing killed (the old horde20 bug)
            kills = await score('ar_kills');
            if (kills > 0 || (elapsed > 5 && early_zero === null)) { outcome = 'cleared'; break; }
            // (2026-12-26) a 0 in the first seconds with nothing killed is read again for 1 s (real) before the fight
            // is called invalid: mobs still loading come back (the fight goes on), a kill's score arriving late counts
            early_zero ??= realNow();
            if (realNow() - early_zero >= 1000) { outcome = 'invalid'; invalid_why = 'cleared_early'; break; }
            continue;
        }
        early_zero = null;
        if (elapsed > timeout) break;
        if (!agent.inGame()) { outcome = 'agent_left'; break; }
    }
    const time = round1((Date.now() - t0) / 1000);
    const fight_end_ms = recorder?.now();
    const age_end = TIMELINE_RAW ? ageNow() : null;
    await sleep(outcome === 'died' ? 1500 : 300); // the death message arrives
    const tl_to = TIMELINE_RAW ? rawSize() : 0;
    const watched = observer.end();
    let comp = null;
    if (level !== 'none' && companion) {
        const cdied = (await score('ar_deaths', C)) > 0, ch = num(await run(`data get entity ${C} Health`));
        comp = { survived: !cdied, health_left: cdied ? 0 : round1(ch ?? 0), damage_taken: round1((await score('ar_dmg', C)) / 10),
            hits_taken_by: watched.companion_hits_taken_by ?? {}, red_hits: watched.red_hits_on_companion ?? 0,
            death_cause: cdied ? normalizeCause(watched.companion_death_messages?.[0] ?? 'died', C) : null };
        await parkCompanion();
    }
    kills = await score('ar_kills');
    const golem_killed = await score('ar_golemkill');
    const result = {
        scenario: scenario_name, env: env_name, tier: tier_name, repeat, seed, commit: COMMIT, label: argv.label, time_scale: TIME_SCALE,
        picker: process.env.RED_TARGET_PICKER ?? 'nearest', slot: SLOT, summoned, ...swingStats(t0, Date.now()),
        survived: outcome !== 'died', outcome,
        health_left: outcome === 'died' ? 0 : round1(health), lowest_health: round1(min_health),
        time_to_clear: outcome === 'cleared' ? time : null, duration: time,
        kills: kills - golem_killed, mobs: total, mobs_left: left,
        damage_taken: round1((await score('ar_dmg')) / 10), damage_blocked: round1((await score('ar_blocked')) / 10),
        damage_dealt: round1((await score('ar_dealt')) / 10),
        golem_hits: scenario.golem ? watched.golem_hits : null, golem_killed: scenario.golem ? golem_killed > 0 : null,
        golem_alive: scenario.golem ? (await count(`@e[tag=arena_golem,tag=${OWN}]`)) > 0 : null,
        death_cause: outcome === 'died' ? (watched.death_messages[0] ?? 'died (no message seen)') : null,
        hits_taken: watched.hits_taken, hits_taken_by: watched.hits_taken_by, hits_landed: watched.hits_landed,
        at: new Date().toISOString(),
    };
    // (stuck bot, 2026-12-26) a horde, golem horde or skeleton fight that ran out the clock with no hit landed, no damage
    // taken and every mob alive was never fought (the bot stuck): invalid, not a score. Not endermen (0 hits is normal there)
    if (outcome === 'timeout' && /^(horde|golem_horde|skeleton)/.test(scenario_name) && result.hits_landed === 0 && result.damage_taken === 0 && left === total) { result.outcome = 'invalid'; invalid_why = 'stuck'; }
    if (invalid_why) result.invalid_why = invalid_why;
    if (recorder) {
        clearInterval(cam_timer);
        await recorder.stats(`${outcome === 'died' ? 'RED DIED' : outcome === 'cleared' ? 'CLEARED' : 'TIME UP'} at ${time}s   health ${result.health_left}/20   kills ${result.kills}/${total}   damage taken ${result.damage_taken}`);
        await sleep(2500);
        const raw = await recorder.stop();
        const lead = recorder.lead_ms ?? 0; // (lab replay) where the raw video really begins (recorder.js)
        const label = argv['video-label'] ? `_${argv['video-label']}` : '';
        const file = path.join(CONFIG.videos_dir, `red_${scenario_name}_${env_name === 'open' ? '' : env_name + '_'}${tier_name}${label}.mp4`);
        try {
            const from = Math.max(0, fight_start_ms - lead - 1500);
            // from 1.5 s before the mobs, to 2.5 s after the end (the result card). (lab replay) recorder.now() is on the
            // real clock, so under a time scale the cut is the recording's own length of the fight, not its game length
            const { speed } = toMp4(raw, file, from, (fight_start_ms - lead - from) + (fight_end_ms - fight_start_ms) + 2500, 58);
            result.video = { file, speed, from_ms: from, lead_ms: lead, map: video_map.map(([t, ms]) => [t, ms - lead]) };
        } catch (err) { result.video = { error: err.message }; }
    }
    await clearArena();
    let extra = {}; // (lab replay) only with --timeline / --record: a plain run's lines are as before
    if (TIMELINE_RAW) {
        const head = { k: 'fight', trial_id: trial?.trial_id ?? null, batch: argv.batch ?? null, scenario: scenario_name, tier: tier_name, env: env_name, blocks: trial?.blocks ?? null,
            companion: level, seed, repeat, time_scale: TIME_SCALE, slot: SLOT, centre: [CX, Y, CZ], mobs: mobs.map(m => m.type), golem: !!scenario.golem, kit: kit.map(([item, n]) => `${item} x${n}`), commit: COMMIT };
        const tail = { k: 'end', t: age0 !== null && age_end !== null ? round1((age_end - age0) / 20) : time, duration: time, outcome: result.outcome, health_left: result.health_left, kills: result.kills, mobs: total, mobs_left: result.mobs_left,
            damage_taken: result.damage_taken, damage_blocked: result.damage_blocked, hits_taken_by: result.hits_taken_by, golem_hits: result.golem_hits,
            death_cause: result.death_cause, companion: comp, ...(result.video ? { video: result.video } : {}) };
        const lines = fightTimeline(tl_from, tl_to, age0, head, tail);
        appendFileSync(path.resolve(argv.timeline), lines.join('\n') + '\n');
        extra.timeline = { file: path.resolve(argv.timeline), lines: lines.length };
    }
    if (result.video) extra.video = result.video;
    if (trial) { // (climb) the trials.jsonl contract (README.md)
        return { batch: argv.batch ?? '', trial_id: trial.trial_id, scenario: scenario_name, tier: tier_name, env: env_name, blocks: trial.blocks, companion: level,
            seed, repeat, at: result.at, duration: result.duration, outcome: result.outcome, survived: result.survived, mobs: result.mobs, kills: result.kills,
            health_left: result.health_left, lowest_health: result.lowest_health, damage_taken: result.damage_taken, damage_blocked: result.damage_blocked,
            damage_dealt: result.damage_dealt, hits_landed: result.hits_landed, hits_taken_by: result.hits_taken_by, golem_hits: result.golem_hits,
            death_cause: result.outcome === 'died' ? normalizeCause(result.death_cause, R) : null, turn_angle_mean: result.mean_turn_deg,
            companion_survived: comp ? comp.survived : null, companion_health_left: comp?.health_left ?? null, companion_damage_taken: comp?.damage_taken ?? null,
            companion_hits_taken_by: comp?.hits_taken_by ?? null, red_hits_on_companion: comp ? comp.red_hits : null, companion_death_cause: comp?.death_cause ?? null,
            time_scale: TIME_SCALE, slot: SLOT, summoned: result.summoned, mobs_left: result.mobs_left, swings: result.swings, commit: COMMIT,
            ...(result.invalid_why ? { invalid_why: result.invalid_why } : {}), ...extra };
    }
    return { ...result, ...extra };
}

// ---- the runs --------------------------------------------------------------------------------------------------
const results = [...done_runs];
let plan = [];
if (PLAN) { // (climb) the plan from bulk.js: this runner's share, less what trials.jsonl already has
    plan = PLAN.map(p => [p.scenario, p.tier, p.repeat, p.env, p]);
    if (argv.shard) { const [k, n] = argv.shard.split('/').map(Number); plan = plan.filter((_, i) => i % n === k - 1); }
    plan = plan.filter(([, , , , p]) => !done_runs.some(r => r.trial_id === p.trial_id && r.seed === p.seed));
} else {
for (let repeat = 0; repeat < argv.repeats; repeat++)
    for (const s of scenario_names) for (const e of env_names) for (const t of tier_names) plan.push([s, t, repeat, e]);
if (argv.shard) { // the share is taken from the whole plan, so a runner started again takes up the same share
    const [k, n] = argv.shard.split('/').map(Number);
    plan = plan.filter((_, i) => i % n === k - 1);
}
plan = plan.filter(([s, t, repeat, e]) => !done_runs.some(r => r.scenario === s && r.tier === t && r.repeat === repeat && (r.env ?? 'open') === e));
}
writeFileSync(path.join(out_dir, argv.out ? 'runner.json' : 'meta.json'), JSON.stringify({ argv, note: argv.note ?? '', scenarios: scenario_names, tiers: tier_names, started: new Date().toISOString() }, null, 1));
console.log(`${plan.length} runs (${done_runs.length} already in ${out_dir})`);
try {
    for (const [i, [s, t, repeat, e, p]] of plan.entries()) {
        let result = await runOne(s, t, repeat, e, p ?? null);
        // (climb, 2026-12-26) an invalid fight is fought again (same trial and seed, up to 2 more times), so the matching
        // that pairs it with another batch's fight reaches its target; only the last try is written, with how many went before
        const whys = [];
        for (let k = 1; p && k <= 2 && result.outcome === 'invalid'; k++) {
            whys.push(result.invalid_why ?? 'invalid');
            console.log(`  ${s} ${e} ${t} #${repeat}: invalid (${whys.at(-1)}), again (${k}/2)`);
            result = await runOne(s, t, repeat, e, p);
        }
        if (whys.length) Object.assign(result, { invalid_retries: whys.length, invalid_retry_why: whys });
        results.push(result);
        appendFileSync(runs_file, JSON.stringify(result) + '\n');
        console.log(`[${i + 1}/${plan.length}] ${s} ${e} ${t} #${repeat}: ${result.outcome} health ${result.health_left} kills ${result.kills}/${result.mobs} ` +
            `dmg ${result.damage_taken} ${result.time_to_clear !== null ? `clear ${result.time_to_clear}s` : ''}${result.golem_hits ? ` GOLEM HITS ${result.golem_hits}` : ''}` +
            `${result.death_cause ? ` (${result.death_cause})` : ''}${result.video?.file ? ` video ${path.basename(result.video.file)}` : ''}${result.video?.error ? ` video error ${result.video.error}` : ''}`);
        if (!PLAN) { writeFileSync(path.join(out_dir, "results.json"), JSON.stringify(results, null, 1));
        writeFileSync(path.join(out_dir, "summary.md"), summarize(results, `Arena results: ${name}`)); }
    }
} catch (err) {
    console.error(err);
    await shutdown(1);
}
console.log(`\nResults: ${path.join(out_dir, 'summary.md')}`);
await shutdown(0);
