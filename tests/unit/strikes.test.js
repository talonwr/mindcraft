import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { installReflexes, faceForHit, noteHit } from '../../src/agent/reflexes.js';

function fakeBot() {
    const bot = new EventEmitter();
    bot.sent = [];
    bot._client = { write: (name, packet) => bot.sent.push({ name, ...packet }) };
    bot.entity = { position: new Vec3(0, 64, 0), yaw: 0, pitch: 0, onGround: true, velocity: new Vec3(0, 0, 0) };
    bot.entities = {};
    bot.health = 20;
    bot.tick_handlers = { early: [], late: [] };
    bot.modes = { behavior_log: '', isOn: () => true };
    return bot;
}
const tick = (bot) => { for (const handler of bot.tick_handlers.late) { try { handler.fn(); } catch (err) { /* not under test */ } } };

test('a hit in passing shows the bot facing the mob, then where it really looks, and never turns it', () => {
    const bot = fakeBot();
    installReflexes(bot);
    // the bot looks north (yaw 0 is -z); the zombie stands east of it (+x), which is yaw -90 to the server
    faceForHit(bot, { id: 7, name: 'zombie', height: 1.95, position: new Vec3(2, 64, 0) });
    assert.equal(bot.sent.length, 1);
    assert.equal(bot.sent[0].name, 'look');
    assert.ok(Math.abs(bot.sent[0].yaw - 270) < 0.01 || Math.abs(bot.sent[0].yaw + 90) < 0.01, 'yaw ' + bot.sent[0].yaw);
    assert.equal(bot.entity.yaw, 0);
    for (let i = 0; i < 5; i++) tick(bot);
    assert.equal(bot.sent.length, 1, 'still facing it');
    tick(bot);
    assert.equal(bot.sent.length, 2);
    assert.equal(bot.sent[1].yaw, 180); // yaw 0, as the server writes it
    for (let i = 0; i < 20; i++) tick(bot);
    assert.equal(bot.sent.length, 2, 'and said once');
});

test('the behaviors log says a mob was hit, once, and that it died', () => {
    const bot = fakeBot();
    installReflexes(bot);
    const zombie = { id: 7, name: 'zombie', position: new Vec3(2, 64, 0) };
    noteHit(bot, zombie);
    noteHit(bot, zombie);
    assert.equal(bot.modes.behavior_log.match(/Hit a zombie/g).length, 1);
    bot.emit('entityDead', zombie);
    bot.emit('entityGone', zombie);
    assert.equal(bot.modes.behavior_log.match(/Killed the zombie/g).length, 1);
    // one that walks off and is gone later was not killed by the bot
    const other = { id: 8, name: 'zombie_villager', position: new Vec3(2, 64, 0) };
    noteHit(bot, other);
    bot._struck.get(8).at -= 5000;
    bot.emit('entityGone', other);
    assert.match(bot.modes.behavior_log, /Hit a zombie villager/);
    assert.equal(bot.modes.behavior_log.match(/Killed/g).length, 1);
});
