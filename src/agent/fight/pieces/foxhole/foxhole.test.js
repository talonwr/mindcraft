// (lab) foxhole: where RED digs, without a server (made-up ground).
// Run: node --test src/agent/fight/pieces/foxhole/foxhole.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { depthAt, findSite, inHole } from './index.js';

/** ground(x, y, z) -> block name; standing level y = 0, bedrock at -4. */
function world(ground) {
    const me = { position: new Vec3(0.5, 0, 0.5), type: 'player' };
    return { entity: me, entities: {}, digTime: (b) => ({ dirt: 750, grass_block: 900 }[b.name] ?? 7500),
        blockAt: (p) => { const y = Math.floor(p.y); const name = y <= -4 ? 'bedrock' : ground(Math.floor(p.x), y, Math.floor(p.z));
            return { name, boundingBox: name === 'air' ? 'empty' : 'block', diggable: name !== 'bedrock' }; } };
}
const opts = { range: 12, depth: 3, threats: [] };

test('a grass floor: three deep where he stands', () => {
    const bot = world((x, y) => y >= 0 ? 'air' : y === -1 ? 'grass_block' : 'dirt');
    assert.equal(depthAt(bot, new Vec3(0, 0, 0), 3), 3);
    const s = findSite(bot, opts);
    assert.deepEqual([s.top.x, s.top.y, s.top.z, s.depth], [0, 0, 0, 3]);
});

test('a stone floor: nowhere', () => {
    const bot = world((x, y) => y >= 0 ? 'air' : y === -1 ? 'polished_andesite' : 'dirt');
    assert.equal(findSite(bot, opts), null);
});

test('a mound on stone: on top of it, two deep; not past walk_range; not with a mob there first', () => {
    const bot = world((x, y, z) => { // as the arena's hills: 2 high, radius 3, centre (8, 0)
        if (y < 0) return y === -1 ? 'polished_andesite' : 'dirt';
        const d = Math.max(Math.abs(x - 8), Math.abs(z));
        return y < 2 && d <= 3 - y ? (y === 1 ? 'grass_block' : 'dirt') : 'air';
    });
    const s = findSite(bot, opts);
    assert.equal(s.depth, 2);
    assert.equal(s.top.y, 2);
    assert.ok(Math.abs(s.top.x - 8) <= 1 && Math.abs(s.top.z) <= 1);
    assert.equal(findSite(bot, { ...opts, range: 4 }), null);
    assert.equal(findSite(bot, { ...opts, threats: [{ position: new Vec3(8, 2, 0) }] }), null);
});

test('not beside a friend', () => {
    const bot = world((x, y) => y >= 0 ? 'air' : 'dirt');
    bot.entities[2] = { type: 'player', position: new Vec3(1.5, 0, 0.5) };
    const s = findSite(bot, opts);
    assert.ok(Math.hypot(s.top.x - 1, s.top.z) >= 2);
});

test('in his hole only when down it', () => {
    const bot = world((x, y) => y >= 0 ? 'air' : 'dirt');
    const site = { top: new Vec3(0, 0, 0), depth: 3 };
    assert.equal(inHole(bot, null), false);
    assert.equal(inHole(bot, site), false);
    bot.entity.position = new Vec3(0.5, -3, 0.5);
    assert.equal(inHole(bot, site), true);
    bot.entity.position = new Vec3(1.5, -3, 0.5);
    assert.equal(inHole(bot, site), false);
});

test('no site behind a wall two high, nor one that failed before', () => {
    const wall = (x, y) => x === 4 && y >= 0 && y < 2;
    const bot = world((x, y) => wall(x, y) ? 'stone' : y >= 0 ? 'air' : y === -1 && x < 6 ? 'polished_andesite' : 'dirt');
    assert.equal(findSite(bot, opts), null);
    const open = world((x, y) => y >= 0 ? 'air' : 'dirt');
    assert.notDeepEqual(findSite(open, { ...opts, not: new Set(['0,0,0']) }).top, new Vec3(0, 0, 0));
});
