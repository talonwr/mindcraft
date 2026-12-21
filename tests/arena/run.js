#!/usr/bin/env node
// The combat arena: puts RED (this checkout's fighting code, no language model) in a walled arena with a gear
// tier and a scenario's mobs, and scores the fight from the server's side. See README.md.
//
//   node tests/arena/run.js --scenarios horde10 --tiers iron --repeats 3
//   node tests/arena/run.js --suite core --repeats 3 --name baseline --record
//
// It needs the arena server running (tests/arena/server.sh start). It never starts or stops the server itself.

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

const argv = yargs(hideBin(process.argv))
    .option('suite', { type: 'string', describe: `a set of scenarios and tiers: ${Object.keys(SUITES).join(', ')}` })
    .option('scenarios', { type: 'string', describe: `comma list: ${Object.keys(SCENARIOS).join(', ')}` })
    .option('tiers', { type: 'string', describe: `comma list: ${TIER_ORDER.join(', ')}` })
    .option('repeats', { type: 'number', default: 3 })
    .option('name', { type: 'string', describe: 'results go in results/<name>/ (default: a timestamp)' })
    .option('record', { type: 'string', describe: 'record MP4s: "first" (first repeat of each scenario x tier), "all", or a comma list of scenarios (first repeat)' })
    .option('video-label', { type: 'string', default: '', describe: 'added to the video file names' })
    .strict().parse();

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const round1 = (v) => Math.round(v * 10) / 10;
const suite = argv.suite ? SUITES[argv.suite] : null;
if (argv.suite && !suite) throw new Error(`no suite ${argv.suite}`);
const scenario_names = argv.scenarios ? argv.scenarios.split(',') : suite?.scenarios;
const tier_names = argv.tiers ? argv.tiers.split(',') : suite?.tiers ?? TIER_ORDER;
if (!scenario_names) throw new Error('give --suite or --scenarios');
for (const s of scenario_names) if (!SCENARIOS[s]) throw new Error(`no scenario ${s}`);
for (const t of tier_names) if (!TIERS[t]) throw new Error(`no tier ${t}`);

const name = argv.name ?? new Date().toISOString().replace(/[:.]/g, '-').substring(0, 19);
const out_dir = path.join(CONFIG.results_dir, name);
mkdirSync(out_dir, { recursive: true });
const runs_file = path.join(out_dir, 'runs.jsonl');
const done_runs = existsSync(runs_file) ? readFileSync(runs_file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

const R = CONFIG.bot_name;
const Y = ARENA.y, H = ARENA.half;
const rcon = new Rcon(CONFIG.host, CONFIG.rcon_port, CONFIG.rcon_password);
await rcon.connect();
const run = (cmd) => rcon.run(cmd);
const num = (reply) => { const m = String(reply).match(/(-?\d+(?:\.\d+)?)[a-z]?\s*$/i); return m ? Number(m[1]) : null; };
const score = async (objective) => Number((await run(`scoreboard players get ${R} ${objective}`)).match(/has (-?\d+)/)?.[1] ?? 0);
const count = async (selector) => Number((await run(`execute if entity ${selector}`)).match(/count: (\d+)/i)?.[1] ?? 0);
const box = `x=${-H - 3},y=${Y - 4},z=${-H - 3},dx=${2 * H + 6},dy=48,dz=${2 * H + 6}`;

// ---- the world, once -------------------------------------------------------------------------------------------
const GAMERULES = [['spawn_mobs', 'doMobSpawning', false], ['advance_time', 'doDaylightCycle', false], ['advance_weather', 'doWeatherCycle', false],
    ['immediate_respawn', 'doImmediateRespawn', true], ['keep_inventory', 'keepInventory', true], ['mob_griefing', 'mobGriefing', true],
    ['spawn_phantoms', 'doInsomnia', false], ['spawn_patrols', 'doPatrolSpawning', false], ['spawn_wandering_traders', 'doTraderSpawning', false],
    ['natural_health_regeneration', 'naturalRegeneration', true], ['show_death_messages', 'showDeathMessages', true]];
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

async function buildArena() {
    await run(`fill ${-H - 1} ${Y - 1} ${-H - 1} ${H + 1} ${Y - 1} ${H + 1} polished_andesite`);
    await run(`fill ${-H - 1} ${Y} ${-H - 1} ${H + 1} ${Y + 14} ${H + 1} air`);
    const W = ARENA.wall_height - 1;
    await run(`fill ${-H - 1} ${Y} ${-H - 1} ${H + 1} ${Y + W} ${-H - 1} stone_bricks`);
    await run(`fill ${-H - 1} ${Y} ${H + 1} ${H + 1} ${Y + W} ${H + 1} stone_bricks`);
    await run(`fill ${-H - 1} ${Y} ${-H - 1} ${-H - 1} ${Y + W} ${H + 1} stone_bricks`);
    await run(`fill ${H + 1} ${Y} ${-H - 1} ${H + 1} ${Y + W} ${H + 1} stone_bricks`);
}

// ---- RED, and the camera ---------------------------------------------------------------------------------------
const agent = new Agent(out_dir);
const observer = new Observer();
let stopping = false;
async function shutdown(code) {
    if (stopping) return;
    stopping = true;
    try { await run(`kill @e[type=!player,${box}]`); } catch { /* server gone */ }
    await agent.stop();
    await observer.stop();
    rcon.close();
    process.exit(code);
}
process.on('SIGINT', () => shutdown(130));
process.on('SIGTERM', () => shutdown(143));

await run(`kill @e[type=!player,${box}]`);
await buildArena();
await run(`setworldspawn ${ARENA.lobby.join(' ')}`);
console.log(`Starting ${R} (mock model, live modes) and ${CONFIG.cam_name}...`);
await agent.start();
await observer.start();
await run(`gamemode spectator ${CONFIG.cam_name}`);
await run(`tp ${CONFIG.cam_name} 0 ${Y + 22} 0`);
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
    await run(`spawnpoint ${R} ${ARENA.lobby.join(' ')}`);
    await run(`effect give ${R} minecraft:resistance 10 255 true`);
    for (let i = 0; i < 8; i++) { if (/Teleported/i.test(await run(`tp ${R} 0.5 ${Y} 0.5 0 0`))) break; await sleep(750); }
    await run(`clear ${R}`);
    for (const [item, n, slot] of kit) await run(slot ? `item replace entity ${R} ${slot} with ${item} ${n}` : `give ${R} ${item} ${n}`);
    await run(`effect give ${R} minecraft:instant_health 1 20 true`);
    await run(`effect give ${R} minecraft:saturation 1 20 true`);
    await sleep(2500); // his client catches up with the place and the kit
    await run(`effect clear ${R}`);
    await run(`extinguish ${R}`).catch(() => {});
    for (const obj of ['ar_deaths', 'ar_dmg', 'ar_blocked', 'ar_kills', 'ar_golemkill', 'ar_dealt']) await run(`scoreboard players set ${R} ${obj} 0`);
}

async function runOne(scenario_name, tier_name, repeat) {
    const scenario = SCENARIOS[scenario_name], tier = TIERS[tier_name];
    const seed = `${scenario_name}:${repeat}`; // the same places for every tier and every version of the code
    const record = wantsVideo(scenario_name, repeat);
    if (!agent.inGame() && !await agent.waitInGame(60)) throw new Error(`${R} is not in the game. See ${agent.log_path}`);

    await run(`kill @e[type=!player,${box}]`);
    await buildArena();
    await run(`tp ${CONFIG.cam_name} 0 ${Y + 22} 0`);
    let recorder = null;
    if (record) {
        if (!viewer_started) { await observer.startViewer(); viewer_started = true; }
        recorder = new Recorder();
        await recorder.start(out_dir);
        await recorder.title(`RED vs ${scenario.title}\nGear: ${tier.title}`);
        await recorder.stats('setting up...');
    }
    await resetRed([...tier.kit, ...(scenario.kit_extra ?? [])]);
    await run(`kill @e[type=item,${box}]`);

    const random = rng(seed);
    const mobs = scenario.mobs(random);
    for (const mob of mobs) {
        let nbt = mobNbt(mob);
        if (mob.provoke && red_uuid) nbt = nbt.replace(/}$/, `,AngryAt:[I;${red_uuid}],AngerTime:2400}`);
        const reply = await run(`summon ${mob.type} ${mob.at[0] + 0.5} ${Y + (mob.dy ?? 0)} ${mob.at[1] + 0.5} ${nbt}`);
        if (!/Summoned/i.test(reply)) console.log(`  summon ${mob.type} failed: ${reply}`);
    }
    if (scenario.golem) await run(`summon iron_golem 3.5 ${Y} 1.5 {Tags:["arena_golem"],PlayerCreated:1b,PersistenceRequired:1b}`);
    const total = mobs.length;
    observer.begin();
    const t0 = Date.now();
    const fight_start_ms = recorder?.now();
    let cam_timer = null;
    if (recorder) cam_timer = setInterval(() => observer.moveCamera({ x: 0.5, y: Y + 1, z: 0.5 },(Date.now() - t0) / 1000), 66);

    let outcome = 'timeout', health = 20, min_health = 20, left = total, deaths = 0, kills = 0;
    while (true) {
        await sleep(250);
        const elapsed = (Date.now() - t0) / 1000;
        deaths = await score('ar_deaths');
        left = await count(`@e[tag=arena_mob,${box}]`);
        if (deaths > 0) { outcome = 'died'; health = 0; min_health = 0; break; }
        const h = num(await run(`data get entity ${R} Health`));
        if (h !== null) { health = h; min_health = Math.min(min_health, h); }
        if (recorder) {
            kills = await score('ar_kills');
            await recorder.stats(`t ${elapsed.toFixed(0).padStart(3)}s   RED health ${health.toFixed(1).padStart(4)}/20   mobs left ${left}/${total}   kills ${kills}`);
        }
        if (left === 0) { outcome = 'cleared'; break; }
        if (elapsed > scenario.timeout) break;
        if (!agent.inGame()) { outcome = 'agent_left'; break; }
    }
    const time = round1((Date.now() - t0) / 1000);
    await sleep(outcome === 'died' ? 1500 : 300); // the death message arrives
    const watched = observer.end();
    kills = await score('ar_kills');
    const golem_killed = await score('ar_golemkill');
    const result = {
        scenario: scenario_name, tier: tier_name, repeat, seed,
        survived: outcome !== 'died', outcome,
        health_left: outcome === 'died' ? 0 : round1(health), lowest_health: round1(min_health),
        time_to_clear: outcome === 'cleared' ? time : null, duration: time,
        kills: kills - golem_killed, mobs: total, mobs_left: left,
        damage_taken: round1((await score('ar_dmg')) / 10), damage_blocked: round1((await score('ar_blocked')) / 10),
        damage_dealt: round1((await score('ar_dealt')) / 10),
        golem_hits: scenario.golem ? watched.golem_hits : null, golem_killed: scenario.golem ? golem_killed > 0 : null,
        golem_alive: scenario.golem ? (await count(`@e[tag=arena_golem,${box}]`)) > 0 : null,
        death_cause: outcome === 'died' ? (watched.death_messages[0] ?? 'died (no message seen)') : null,
        hits_taken: watched.hits_taken, hits_taken_by: watched.hits_taken_by, hits_landed: watched.hits_landed,
        at: new Date().toISOString(),
    };
    if (recorder) {
        clearInterval(cam_timer);
        await recorder.stats(`${outcome === 'died' ? 'RED DIED' : outcome === 'cleared' ? 'CLEARED' : 'TIME UP'} at ${time}s   health ${result.health_left}/20   kills ${result.kills}/${total}   damage taken ${result.damage_taken}`);
        await sleep(2500);
        const raw = await recorder.stop();
        const label = argv['video-label'] ? `_${argv['video-label']}` : '';
        const file = path.join(CONFIG.videos_dir, `red_${scenario_name}_${tier_name}${label}.mp4`);
        try {
            const from = Math.max(0, fight_start_ms - 1500);
            // from 1.5 s before the mobs, to 2.5 s after the end (the result card)
            const { speed } = toMp4(raw, file, from, (fight_start_ms - from) + time * 1000 + 2500, 58);
            result.video = { file, speed };
        } catch (err) { result.video = { error: err.message }; }
    }
    await run(`kill @e[type=!player,${box}]`);
    return result;
}

// ---- the runs --------------------------------------------------------------------------------------------------
const results = [...done_runs];
const plan = [];
for (let repeat = 0; repeat < argv.repeats; repeat++)
    for (const s of scenario_names) for (const t of tier_names)
        if (!done_runs.some(r => r.scenario === s && r.tier === t && r.repeat === repeat)) plan.push([s, t, repeat]);
writeFileSync(path.join(out_dir, 'meta.json'), JSON.stringify({ argv, scenarios: scenario_names, tiers: tier_names, started: new Date().toISOString() }, null, 1));
console.log(`${plan.length} runs (${done_runs.length} already in ${out_dir})`);
try {
    for (const [i, [s, t, repeat]] of plan.entries()) {
        const result = await runOne(s, t, repeat);
        results.push(result);
        appendFileSync(runs_file, JSON.stringify(result) + '\n');
        console.log(`[${i + 1}/${plan.length}] ${s} ${t} #${repeat}: ${result.outcome} health ${result.health_left} kills ${result.kills}/${result.mobs} ` +
            `dmg ${result.damage_taken} ${result.time_to_clear !== null ? `clear ${result.time_to_clear}s` : ''}${result.golem_hits ? ` GOLEM HITS ${result.golem_hits}` : ''}` +
            `${result.death_cause ? ` (${result.death_cause})` : ''}${result.video?.file ? ` video ${path.basename(result.video.file)}` : ''}${result.video?.error ? ` video error ${result.video.error}` : ''}`);
        writeFileSync(path.join(out_dir, 'results.json'), JSON.stringify(results, null, 1));
        writeFileSync(path.join(out_dir, 'summary.md'), summarize(results, `Arena results: ${name}`));
    }
} catch (err) {
    console.error(err);
    await shutdown(1);
}
console.log(`\nResults: ${path.join(out_dir, 'summary.md')}`);
await shutdown(0);
