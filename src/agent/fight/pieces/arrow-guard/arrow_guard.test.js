// (lab) arrow-guard: the pillager bolt timing without a server (made-up bot and pillager).
// Run: node --test src/agent/fight/pieces/arrow-guard/arrow_guard.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { nextBolt } from './index.js';

function world(dist = 8) {
    const pillager = { id: 7, name: 'pillager', position: new Vec3(dist, 0, 0), height: 1.95, metadata: [] };
    const bot = {
        entity: { position: new Vec3(0, 0, 0), eyeHeight: 1.62 },
        entities: { 7: pillager },
        blockAt: () => null, // open air
    };
    return { bot, pillager };
}
const setCharging = (p, on) => { p.metadata[8] = on ? 1 : 0; };

test('charging: no guard; the end of the charge: guard from 1 s on; a new charge: the bolt in the air', () => {
    const { bot, pillager } = world(8);
    let t = 1000;
    setCharging(pillager, true);
    assert.ok(nextBolt(bot, 16, t).due > 700);
    for (t = 1100; t <= 2250; t += 50) nextBolt(bot, 16, t); // charging, watched
    setCharging(pillager, false);
    t += 50; const done = t;
    assert.ok(nextBolt(bot, 16, t).due > 700, 'just loaded: the bolt is a second off');
    for (; t < done + 600; t += 50) nextBolt(bot, 16, t);
    assert.ok(nextBolt(bot, 16, t).due > 700, 'not yet');
    for (; t < done + 900; t += 50) nextBolt(bot, 16, t);
    assert.ok(nextBolt(bot, 16, t).due <= 700, 'lead_ms before the earliest bolt: raise');
    for (; t < done + 1500; t += 50) assert.ok(nextBolt(bot, 16, t).due <= 700, 'held while it may come');
    setCharging(pillager, true); t += 50;
    assert.equal(nextBolt(bot, 16, t).due, 0, 'fired: in the air');
    t += 400;
    for (let k = 0; k < 3; k++, t += 50) nextBolt(bot, 16, t);
    assert.ok(nextBolt(bot, 16, t).due > 700, 'charging again');
});

test('loaded past the longest delay with nothing fired: not guarded', () => {
    const { bot, pillager } = world(8);
    let t = 0;
    setCharging(pillager, true);
    for (; t <= 1300; t += 50) nextBolt(bot, 16, t);
    setCharging(pillager, false);
    const done = t;
    for (; t < done + 2400; t += 50) nextBolt(bot, 16, t);
    assert.equal(nextBolt(bot, 16, t), null);
});

test('first seen not charging: a short guard only', () => {
    const { bot } = world(6);
    let t = 0;
    assert.ok(nextBolt(bot, 16, t).due <= 700);
    for (; t < 900; t += 50) nextBolt(bot, 16, t);
    assert.equal(nextBolt(bot, 16, t), null);
});

test('no line to RED: not guarded', () => {
    const { bot } = world(6);
    bot.blockAt = () => ({ boundingBox: 'block', name: 'stone' });
    assert.equal(nextBolt(bot, 16, 0), null);
});
