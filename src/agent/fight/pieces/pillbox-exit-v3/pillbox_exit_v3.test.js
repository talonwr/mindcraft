// (lab) pillbox v3: when RED may leave his cell and over which wall, without a server.
// Run: node --test src/agent/fight/pieces/pillbox-exit-v3/pillbox_exit_v3.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { outFor, wayOut, wayThrough, standBy, sweptWith, sameFight, onHim, stepOut, walkTo, versions } from './index.js';

const CELL = new Vec3(0, 0, 0);
const key = (x, y, z) => `${x},${y},${z}`;
/** RED in a sealed cell at 0,0,0 on flat stone; extra: more solid blocks. */
function box(mobs = [], extra = []) {
    const blocks = new Set([key(0, 2, 0), ...extra]);
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const y of [0, 1]) blocks.add(key(x, y, z));
    const entity = { position: new Vec3(0.5, 0, 0.5), type: 'player', onGround: true };
    const entities = { 0: entity };
    mobs.forEach((m, i) => { entities[i + 1] = { id: i + 1, type: 'hostile', isValid: true, height: 1.95, width: 0.6, metadata: [], ...m, position: new Vec3(...m.at) }; });
    return { entity, entities, health: 20, inventory: { items: () => [], slots: [] },
        blockAt: (p) => { const f = p.floored(); const s = f.y < 0 || blocks.has(key(f.x, f.y, f.z)); return { name: s ? 'cobblestone' : 'air', boundingBox: s ? 'block' : 'empty', position: f }; } };
}
const zombie = (...at) => ({ name: 'zombie', at });

test('out for zombies, the nearest first', () => {
    const about = outFor(box([zombie(12, 0, 0), zombie(5, 0, 0)]));
    assert.deepEqual(about.map(e => e.position.x), [5, 12]);
});

test('in for nobody, a trident, a skeleton or a creeper', () => {
    assert.equal(outFor(box()), null);
    assert.equal(outFor(box([zombie(5, 0, 0), { name: 'drowned', at: [20, 0, 0], heldItem: { name: 'trident' } }])), null);
    assert.equal(outFor(box([zombie(5, 0, 0), { name: 'skeleton', at: [9, 0, 0] }])), null);
    assert.equal(outFor(box([{ name: 'creeper', at: [9, 0, 0] }])), null);
});

test('in with an iron golem about', () => {
    assert.equal(outFor(box([zombie(5, 0, 0), { name: 'iron_golem', at: [9, 0, 0] }])), null);
});

test('a drowned without a trident is no reason to stay', () => {
    assert.equal(outFor(box([{ name: 'drowned', at: [9, 0, 0] }])).length, 1);
});

test('over the wall toward the walker, not where the roof block rests', () => {
    assert.deepEqual(wayOut(box(), CELL, new Vec3(8, 0, 0.5)), new Vec3(1, 0, 0));
    assert.notDeepEqual(wayOut(box([], [key(1, 2, 0)]), CELL, new Vec3(8, 0, 0.5)), new Vec3(1, 0, 0));
    assert.equal(wayOut(box([], [key(0, 3, 0)]), CELL, new Vec3(8, 0, 0.5)), null);
});

test('under a ceiling, through the wall toward the walker', () => {
    assert.deepEqual(wayThrough(box([], [key(0, 3, 0)]), CELL, new Vec3(0.5, 0, 9)), new Vec3(0, 0, 1));
    assert.notDeepEqual(wayThrough(box([], [key(0, 0, 2)]), CELL, new Vec3(0.5, 0, 9)), new Vec3(0, 0, 1));
});

test('a zombie down a hole is hit from its edge', () => {
    const bot = box([zombie(4.5, -2, 0.5)]), at = bot.blockAt;
    bot.blockAt = (p) => { const f = p.floored(); return f.x === 4 && f.z === 0 && f.y >= -2 ? { name: 'air', boundingBox: 'empty', position: f } : at(p); };
    assert.deepEqual(standBy(bot, bot.entities[1]), new Vec3(3.5, 0, 0.5));
});

test('a golem at the corner of the sweep is spared, one well off is not in the way', () => {
    const at = (x, z, width) => ({ position: new Vec3(x, 0, z), width });
    assert.equal(sweptWith(at(1.9, 1.9, 1.4), at(0, 0, 0.6)), true);
    assert.equal(sweptWith(at(3, 0, 1.4), at(0, 0, 0.6)), false);
});

test('the next pack is another fight: he may wall in at once', () => {
    const bot = box([zombie(5, 0, 0), zombie(20, 0, 0)]); // ids 1 and 2
    assert.equal(sameFight(bot, new Set([1, 2])), true);
    assert.equal(sameFight(bot, new Set([1])), true);
    assert.equal(sameFight(bot, new Set([2])), false);
    assert.equal(sameFight(bot, new Set([7])), false);
});

test('a walker beside him ends the hunt, one down a hole does not', () => {
    assert.equal(onHim(box([zombie(3, 0, 0)])), true);
    assert.equal(onHim(box([zombie(2.5, -2, 0)])), false);
});

test('pillbox off: no plan', async () => {
    const ctx = { bot: box([zombie(5, 0, 0)]), now: Date.now(), goes: true, opt: () => false };
    assert.equal(await versions['tactics.pillbox_exit'].v3({ isIdle: () => true }, ctx), null);
});

/** A bot that moves 0.1 a tick along x: on the wall's top (1.0 up) until its box is past it, then falling for 3 ticks. */
function walker() {
    const bot = { interrupt_code: false, lookAt: async () => {}, setControlState: () => {}, entity: { position: new Vec3(0.5, 2, 0.5), onGround: true } };
    let falling = 0;
    bot.waitForTicks = async () => {
        bot.entity.position = bot.entity.position.offset(0.1, 0, 0);
        if (bot.entity.position.x - 0.5 > 1.8 && falling < 4) { falling++; bot.entity.onGround = falling === 4; if (falling === 4) bot.entity.position.y = 0; }
    };
    return bot;
}

test('outside only when he is down from the wall', async () => {
    const bot = walker();
    assert.equal(await stepOut(bot, CELL, new Vec3(1, 0, 0), true), true);
    assert.equal(bot.entity.position.y, 0);
    const stuck = walker(); stuck.waitForTicks = async () => { stuck.entity.position = new Vec3(2, 2, 0.5); }; // 1.5 off, still on the wall
    assert.equal(await stepOut(stuck, CELL, new Vec3(1, 0, 0), true), false);
});

test('a walk gives the pathfinder its movements back, whether it got there or threw', async () => {
    const registry = (await import('minecraft-data')).default('1.21.1');
    for (const fails of [false, true]) {
        const usual = { canDig: true }, seen = [];
        const bot = { registry, entity: { position: new Vec3(0.5, 0, 0.5) }, clearControlStates: () => {},
            pathfinder: { movements: usual, setMovements(m) { this.movements = m; seen.push(m); }, setGoal() {}, isMoving: () => true } };
        const walk = walkTo(bot, new Vec3(0.5, 0, 0.5), () => { if (fails) throw new Error('x'); return true; });
        if (fails) await assert.rejects(walk); else assert.equal(await walk, true);
        assert.equal(seen[0].canDig, false);
        assert.equal(bot.pathfinder.movements, usual);
    }
});
