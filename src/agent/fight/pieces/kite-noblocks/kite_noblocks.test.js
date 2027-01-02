// (lab) kite v2: when RED has blocks he can use, without a server.
// Run: node --test src/agent/fight/pieces/kite-noblocks/kite_noblocks.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { resolveSettings } from '../../settings.js';
import { usable, settled, stoppable, plan, versions } from './index.js';
import { plan as v1 } from '../kite/index.js';

const SETTINGS = resolveSettings({ tactics: { kite: { on: true, min_mobs: 1, max_armour: 7 } } });
const opt = (p) => p.split('.').reduce((x, k) => x?.[k], SETTINGS);
const key = (x, y, z) => `${x},${y},${z}`;
/** RED at 0,0,0 on flat stone with a bow, these items and mobs; walls: more solid blocks. */
function red({ items = {}, mobs = [], walls = [] } = {}) {
    const blocks = new Set(walls);
    const entity = { id: 0, position: new Vec3(0.5, 0, 0.5), type: 'player', onGround: true };
    const entities = { 0: entity };
    mobs.forEach(([name, x], i) => { entities[i + 1] = { id: i + 1, name, type: 'hostile', isValid: true, height: 1.95, width: 0.6, metadata: [], position: new Vec3(x, 0, 0.5) }; });
    const pack = Object.entries({ bow: 1, arrow: 64, ...items }).map(([name, n]) => ({ name, count: n, type: name === 'dirt' ? 1 : name === 'cobblestone' ? 2 : 99 }));
    return { entity, entities, health: 20, interrupt_code: false, inventory: { items: () => pack, slots: [] },
        blockAt: (p) => { const f = p.floored(), s = f.y < 0 || blocks.has(key(f.x, f.y, f.z)); return { name: s ? 'stone' : 'air', boundingBox: s ? 'block' : 'empty', position: f }; } };
}
const CELL = [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([x, z]) => [key(x, 0, z), key(x, 1, z)]);
const SKELETON = [['skeleton', 9]], ZOMBIE = [['zombie', 9]];

test('enough for a cell is usable against anything, in any kind the box takes', () => {
    assert.equal(usable(red({ items: { cobblestone: 64 }, mobs: SKELETON }), opt), true);
    assert.equal(usable(red({ items: { oak_planks: 6, dirt: 4 }, mobs: SKELETON }), opt), true);
    assert.equal(usable(red({ items: { sand: 64 }, mobs: SKELETON }), opt), false);
    assert.equal(usable(red({ mobs: SKELETON }), opt), false);
});

test('a few are usable only where the pillar is an answer', () => {
    assert.equal(usable(red({ items: { dirt: 3 }, mobs: ZOMBIE }), opt), true);
    assert.equal(usable(red({ items: { dirt: 2 }, mobs: ZOMBIE }), opt), false);
    assert.equal(usable(red({ items: { oak_planks: 9 }, mobs: ZOMBIE }), opt), false);
    assert.equal(usable(red({ items: { dirt: 9 }, mobs: SKELETON }), opt), false);
    assert.equal(usable(red({ items: { dirt: 9 }, mobs: [...ZOMBIE, ...SKELETON] }), opt), false);
});

test('out of blocks in his cell he stays in it, roof off or a window open', () => {
    assert.equal(settled(red({ walls: CELL, mobs: SKELETON })), true);
    assert.equal(settled(red({ walls: CELL.slice(1), mobs: SKELETON })), true);
    assert.equal(settled(red({ walls: CELL.slice(4), mobs: SKELETON })), false);
});

test('the run ends when he has blocks again, and the bot is otherwise the same one', () => {
    const bot = red(); let stop = false;
    const b = stoppable(bot, () => stop);
    assert.equal(b.interrupt_code, false);
    stop = true;
    assert.equal(b.interrupt_code, true);
    b.towering = true;
    assert.equal(bot.towering, true);
    assert.equal(b.entity, bot.entity);
});

test('with blocks no plan, without them the plan v1 makes', async () => {
    const ctx = (bot, now) => ({ bot, now, goes: true, opt });
    assert.equal(versions['tactics.kite'].v2, plan);
    assert.equal(await plan({}, ctx(red({ items: { cobblestone: 64 }, mobs: SKELETON }), 1e6)), null);
    assert.equal(await plan({}, ctx(red({ walls: CELL, mobs: SKELETON }), 2e6)), null);
    const p = await plan({}, ctx(red({ mobs: SKELETON }), 3e6)), q = await v1({}, ctx(red({ mobs: SKELETON }), 4e6));
    assert.equal(p.owner, q.owner);
    assert.equal(p.message, q.message);
});

test('kite off: no plan', async () => {
    assert.equal(await plan({}, { bot: red({ mobs: SKELETON }), now: 5e6, goes: true, opt: () => false }), null);
});
