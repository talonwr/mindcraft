// (jitter) "when you are going to a destination you keep on jumping back and forth then going". The real pathfinder
// executor and goToGoal walking a made-up world, with prismarine-physics moving the bot: no server. The search is
// given 2 ms a tick (the bot's is 40 ms, on a real world many times slower a node), so that it takes some ticks, as
// it does in play, and the bot walks its guesses meanwhile. A wall of a hill stands across the way to the goal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { setImmediate } from 'timers';
import { createRequire } from 'module';
import { Vec3 } from 'vec3';
import pf from 'mineflayer-pathfinder';
import * as mc from '../../src/utils/mcdata.js';
import * as skills from '../../src/agent/library/skills.js';

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.1');
const Block = require('prismarine-block')(registry);
const { Physics, PlayerState } = require('prismarine-physics');
mc.useVersion('1.21.1');

// stone at y 63 and under; a hill of dirt from x 5 to 34, z -25..25, up to y 75, in the way of a walk east at z 0
function hillWorld() {
    const ids = { stone: registry.blocksByName.stone, dirt: registry.blocksByName.dirt, air: registry.blocksByName.air };
    const nameAt = (x, y, z) => {
        if (Math.abs(z) > 60 || x < -30 || x > 90) return null;
        if (y <= 63) return 'stone';
        if (x >= 5 && x <= 34 && Math.abs(z) <= 25 && y <= 75) return 'dirt';
        return 'air';
    };
    return (pos) => {
        const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
        const name = nameAt(x, y, z);
        if (name === null) return null;
        const b = Block.fromStateId(ids[name].defaultState, 0);
        b.position = new Vec3(x, y, z);
        b.skyLight = name === 'air' ? 15 : 0;
        return b;
    };
}

function fakeBot(blockAt, search_ms) {
    const bot = new EventEmitter();
    bot.setMaxListeners(100);
    Object.assign(bot, {
        registry, version: '1.21.1', majorVersion: '1.21', username: 'RED', output: '',
        game: { minY: -64, height: 384, dimension: 'overworld', gameMode: 'survival' },
        entity: { id: 1, position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, yaw: 0, pitch: 0, effects: {}, attributes: {}, height: 1.8, isInWater: false, isInLava: false },
        entities: {}, players: {}, food: 20, oxygenLevel: 20, health: 20, jumpTicks: 0, jumpQueued: false,
        inventory: { items: () => [], slots: [] }, heldItem: null,
        controlState: { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false },
        blockAt: (p) => blockAt(p),
        world: { getBlock: blockAt, getBlockType: p => blockAt(p)?.type ?? 0, getBlockStateId: p => blockAt(p)?.stateId ?? 0, setBlockStateId() {} },
        modes: { isOn: () => false },
    });
    bot.entities[1] = bot.entity;
    bot.setControlState = (k, v) => { bot.controlState[k] = v; };
    bot.getControlState = (k) => bot.controlState[k];
    bot.clearControlStates = () => { for (const k in bot.controlState) bot.controlState[k] = false; };
    bot.look = (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; return Promise.resolve(); };
    bot.lookAt = (p) => {
        const d = p.minus(bot.entity.position.offset(0, 1.62, 0));
        bot.entity.yaw = Math.atan2(-d.x, -d.z);
        bot.entity.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z));
        return Promise.resolve();
    };
    bot.equip = async () => {}; bot.dig = async () => {}; bot.stopDigging = () => {};
    bot.placeBlock = async () => {}; bot.activateBlock = async () => {}; bot.chat = () => {};
    bot.physics = Physics(registry, { getBlock: blockAt });
    pf.pathfinder(bot);
    bot.pathfinder.tickTimeout = search_ms;
    return bot;
}

// walk to the goal, a tick at a time; returns where the bot was at every tick and the path updates
async function walk(bot, goal, fn) {
    const track = [];
    let running = true;
    let walking_from = null; // the tick the pathfinder's own walk began (the searches before it stand still)
    bot.on('path_update', () => { if (walking_from === null) walking_from = track.length; });
    const tick = () => {
        if (!running) return;
        bot.emit('physicsTick');
        const state = new PlayerState(bot, { ...bot.controlState });
        bot.physics.simulatePlayer(state, { getBlock: (p) => bot.blockAt(p) });
        state.apply(bot);
        bot.jumpTicks = state.jumpTicks; bot.jumpQueued = state.jumpQueued;
        track.push(bot.entity.position.clone());
        setImmediate(tick);
    };
    tick();
    try {
        return { ok: await fn(), track, walking_from };
    } finally {
        running = false;
    }
}

// the times the bot turned back: steps of half a block, one heading more than 90 degrees from the last
function reversals(track) {
    const pts = [track[0]];
    for (const p of track) if (Math.hypot(p.x - pts.at(-1).x, p.z - pts.at(-1).z) >= 0.5) pts.push(p);
    const turns = [];
    for (let i = 2; i < pts.length; i++) {
        const a = pts[i - 1].minus(pts[i - 2]), b = pts[i].minus(pts[i - 1]);
        if (a.x * b.x + a.z * b.z < 0) turns.push(`${pts[i - 1].x.toFixed(1)},${pts[i - 1].z.toFixed(1)}`);
    }
    return turns;
}

test('goTo commits to its way: round the hill from the first step, never back and forth', async () => {
    const bot = fakeBot(hillWorld(), 2);
    const goal = new pf.goals.GoalNear(45, 64, 0, 1);
    const { ok, track, walking_from } = await walk(bot, goal, () => skills.goToGoal(bot, goal));
    assert.equal(ok, true);
    assert.ok(goal.isEnd(bot.entity.position.floored()), `arrived (at ${bot.entity.position})`);
    assert.deepEqual(reversals(track), [], 'the bot never turned back');
    // the first steps go round the end of the hill (z away from 0), not at its face (x on toward 5) and back
    const early = track.slice(walking_from, walking_from + 30);
    const where = early.map(p => `${p.x.toFixed(1)},${p.z.toFixed(1)}`).join(' ');
    assert.ok(early.every(p => p.x < 2.5), `no steps on toward the hill first: ${where}`);
    assert.ok(Math.abs(early.at(-1).z) > 3, `but out toward its end: ${where}`);
    assert.equal(bot.pathfinder.sprintJump, true, 'the sprint with jumps is left on');
});

test('goTo lead=<player> still walks, overland, and does not turn back', async () => {
    const bot = fakeBot(hillWorld(), 2);
    // a player who keeps 2.5 blocks behind the bot
    const talon = { id: 2, type: 'player', username: 'Talon', name: 'player', position: new Vec3(-1.5, 64, 0.5), height: 1.8, isValid: true };
    bot.entities[2] = talon;
    bot.players.Talon = { username: 'Talon', entity: talon };
    bot.on('physicsTick', () => {
        const d = talon.position.minus(bot.entity.position), l = Math.hypot(d.x, d.z);
        if (l > 2.5) talon.position = new Vec3(bot.entity.position.x + d.x / l * 2.5, bot.entity.position.y, bot.entity.position.z + d.z / l * 2.5);
    });
    let sprinted = false;
    bot.on('physicsTick', () => { if (bot.controlState.sprint) sprinted = true; });
    const goal = new pf.goals.GoalNear(45, 64, 0, 1);
    const { ok, track } = await walk(bot, goal, () => skills.leading(bot, 'Talon', () => skills.goToGoal(bot, goal)));
    assert.equal(ok, true);
    assert.ok(goal.isEnd(bot.entity.position.floored()));
    assert.deepEqual(reversals(track), []);
    assert.equal(sprinted, false, 'leading is at a walk');
    assert.ok(track.every(p => !(p.x >= 5 && p.x <= 35 && Math.abs(p.z) <= 26 && p.y < 76)), 'not through the hill');
    assert.match(bot.output, /Found a path Talon can follow/);
});

// holdTheWay by itself, on the events the pathfinder sends
function node(x, z) {
    return { x: x + 0.5, y: 64, z: z + 0.5, hash: `${x},64,${z}`, toBreak: [], toPlace: [] };
}
const line = (from, to, z = 0) => Array.from({ length: to - from + 1 }, (_, i) => node(from + i, z));
function holdBot() {
    const bot = new EventEmitter();
    bot.entity = { position: new Vec3(0.5, 64, 0.5) };
    bot.pathfinder = { sprintJump: true, movements: 'walk' };
    return bot;
}
const goal = { heuristic: (n) => Math.hypot(n.x - 40, n.z) };

test('holdTheWay: the seed is walked while the search runs, and a guess that turns the bot round is not', () => {
    const bot = holdBot();
    const seed = { path: line(1, 40, 3), movements: 'walk', from: bot.entity.position.clone() };
    const release = skills.holdTheWay(bot, goal, seed);
    const first = { status: 'partial', path: line(1, 4) };
    bot.emit('path_update', first);
    assert.deepEqual(first.path.map(n => n.hash), seed.path.map(n => n.hash), 'the first guess is the seed');
    assert.notEqual(first.path[0], seed.path[0], 'a copy: the pathfinder takes the digs off its own nodes');
    assert.equal(bot.pathfinder.sprintJump, true, 'sprint jumps stay on while the search runs (the pathfinder keeps a jump over a held way)');
    first.path.splice(0, 2); // the pathfinder walks it
    const other = { status: 'partial', path: line(1, 8, -2) };
    bot.emit('path_update', other);
    assert.equal(other.path[0].hash, '3,64,3', 'a guess another way is replaced by the way being walked');
    const done = { status: 'success', path: line(3, 40, 3) };
    bot.emit('path_update', done);
    assert.equal(done.path.length, 38, 'a finished search is taken as it is');
    assert.equal(bot.pathfinder.sprintJump, true);
    release();
    assert.equal(bot.listenerCount('path_update'), 0);
});

test('holdTheWay: without a seed, the first guess is kept against a guess another way, unless that one comes much nearer', () => {
    const bot = holdBot();
    const release = skills.holdTheWay(bot, goal, null);
    const a = { status: 'partial', path: line(1, 5) };
    bot.emit('path_update', a);
    assert.equal(a.path.length, 5, 'the first guess is walked');
    const same = { status: 'partial', path: line(1, 7) };
    bot.emit('path_update', same);
    assert.equal(same.path.length, 7, 'a guess the same way is taken');
    const flip = { status: 'partial', path: line(0, 9, 2).map((n, i) => (i < 2 ? node(0, i + 1) : n)) };
    bot.emit('path_update', flip);
    assert.equal(flip.path[0].hash, '1,64,0', 'a guess round the other way, hardly nearer, is not');
    const far = { status: 'partial', path: [node(0, 1), node(0, 2), ...line(1, 30, 3)] };
    bot.emit('path_update', far);
    assert.equal(far.path[0].hash, '0,64,1', 'one that comes 10 nearer the goal is');
    // given up on (a block changed, an enemy on the way): the next search starts afresh
    bot.emit('path_reset', 'block_updated');
    const fresh = { status: 'partial', path: line(1, 3, -1) };
    bot.emit('path_update', fresh);
    assert.equal(fresh.path[0].hash, '1,64,-1');
    release();
    assert.equal(bot.pathfinder.sprintJump, true);
});

test('holdTheWay: a seed is not used from somewhere else, or for other movements', () => {
    const bot = holdBot();
    const seed = { path: line(1, 40, 3), movements: 'walk', from: new Vec3(5.5, 64, 0.5) };
    const release = skills.holdTheWay(bot, goal, seed);
    const first = { status: 'partial', path: line(1, 4) };
    bot.emit('path_update', first);
    assert.equal(first.path[0].hash, '1,64,0');
    release();
    const bot2 = holdBot();
    const release2 = skills.holdTheWay(bot2, goal, { ...seed, from: bot2.entity.position.clone(), movements: 'dig' });
    const first2 = { status: 'partial', path: line(1, 4) };
    bot2.emit('path_update', first2);
    assert.equal(first2.path[0].hash, '1,64,0');
    release2();
});

// (jitter, mid-walk) Open ground as the bot is sent it: stone at y 63, air over it with sky light 0 (whole
// stretches of the dunes came so, under nothing at all). A roof of stone from x 20 to 25 at y 68 over part of it.
function openWorld({ roof = false } = {}) {
    const ids = { stone: registry.blocksByName.stone, air: registry.blocksByName.air };
    return (pos) => {
        const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
        if (Math.abs(z) > 40 || x < -30 || x > 120) return null;
        const name = y <= 63 || (roof && y === 68 && x >= 20 && x <= 25) ? 'stone' : 'air';
        const b = Block.fromStateId(ids[name].defaultState, 0);
        b.position = new Vec3(x, y, z);
        b.skyLight = 0;
        return b;
    };
}

test('overland: open ground with no sky light (as the bot gets it) is not dark; the same under a roof is', () => {
    const blockAt = openWorld({ roof: true });
    const step = skills.overlandStep((x, y, z) => blockAt(new Vec3(x, y, z)), true);
    assert.equal(step(blockAt(new Vec3(5, 64, 0))), 0, 'nothing over it: open ground, whatever its light says');
    assert.equal(step(blockAt(new Vec3(5, 63, 0))), 0, 'and a block of it to dig');
    assert.equal(step(blockAt(new Vec3(22, 64, 0))), skills.OVERLAND.dark_step, 'under the roof, with no light: dark');
});

test('goTo across open ground with no sky light: the way straight on, sprint jumps while the search runs, never back', async () => {
    // a search a small slice a tick, so that it runs on for a good part of the walk and the bot walks its guesses
    const bot = fakeBot(openWorld(), 0.3);
    const goal = new pf.goals.GoalNear(90, 64, 0, 1);
    let partial = 0, hops_searching = 0;
    bot.on('path_update', (r) => { if (r.status === 'partial') partial++; });
    bot.on('physicsTick', () => { if (bot.pathfinder._how === 'hop' && !bot.entity.onGround && partial && bot.listenerCount('path_update') > 1) hops_searching++; });
    const { ok, track } = await walk(bot, goal, () => skills.goToGoal(bot, goal));
    assert.equal(ok, true);
    assert.ok(goal.isEnd(bot.entity.position.floored()), `arrived (at ${bot.entity.position})`);
    assert.deepEqual(reversals(track), [], 'the bot never turned back');
    assert.ok(track.every(p => Math.abs(p.z) < 2), 'straight on: no way round open ground as if it were a cave');
    assert.ok(partial > 0, 'the search ran on while the bot walked');
    assert.ok(hops_searching > 0, 'and the bot ran with sprint jumps meanwhile');
});
