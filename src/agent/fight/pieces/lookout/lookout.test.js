// (lab) lookout: the parts that need no server. Run: node --test src/agent/fight/pieces/lookout/lookout.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { haltable, walled } from './index.js';

test('the pillbox sees a halt as an interrupt, and everything else as the bot itself', () => {
    const bot = { interrupt_code: false, towering: false, health: 20, me() { return this.health; } };
    const halt = { now: false }, seen = haltable(bot, halt);
    assert.equal(!!seen.interrupt_code, false);
    halt.now = true;
    assert.equal(seen.interrupt_code, true);
    assert.equal(bot.interrupt_code, false);
    seen.towering = true;
    assert.equal(bot.towering, true);
    assert.equal(seen.me(), 20);
    halt.now = false; bot.interrupt_code = true;
    assert.equal(seen.interrupt_code, true);
});

test('walled: all eight side blocks, the roof does not matter', () => {
    const gone = new Set();
    const bot = { blockAt: (p) => ({ boundingBox: (p.x === 0 && p.z === 0) || p.y > 1 || gone.has(`${p.x},${p.y},${p.z}`) ? 'empty' : 'block' }) };
    assert.equal(walled(bot, new Vec3(0, 0, 0)), true);
    gone.add('1,1,0');
    assert.equal(walled(bot, new Vec3(0, 0, 0)), false);
});
