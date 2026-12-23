// (lead) The overland weighting and the lead movements, with the real mineflayer-pathfinder search on a made-up
// world: no server. A walk east across a long hill can go through it (a cave, or by digging) or round its end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { Vec3 } from 'vec3';
import pf from 'mineflayer-pathfinder';
import { overlandStep, leadMovements, OVERLAND } from '../../src/agent/library/skills.js';

const require = createRequire(import.meta.url);
const registry = require('prismarine-registry')('1.21.1');
const Block = require('prismarine-block')(registry);
const AStar = require('mineflayer-pathfinder/lib/astar.js');

// Ground (stone) at y 63 everywhere loaded (|z| <= half_z), the walk at y 64. A hill of dirt (quick to dig by hand) from x 5 to 34,
// z -hill_z..hill_z, up to y 75. With a cave: a 2 high tunnel through it at z 0. Sky light: 15 in the open, and in
// the tunnel 15 less how far in it is from its nearer mouth.
function makeWorld({ cave = false, hill_x = [5, 34], hill_z = 6, half_z = 14 } = {}) {
    const ids = { stone: registry.blocksByName.stone, dirt: registry.blocksByName.dirt, air: registry.blocksByName.air, cave_air: registry.blocksByName.cave_air };
    const nameAt = (x, y, z) => {
        if (Math.abs(z) > half_z || x < -10 || x > 50) return null;
        if (y <= 63) return 'stone';
        const in_hill = x >= hill_x[0] && x <= hill_x[1] && Math.abs(z) <= hill_z && y <= 75;
        if (!in_hill) return 'air';
        if (cave && z === 0 && (y === 64 || y === 65)) return 'cave_air';
        return 'dirt';
    };
    const skyAt = (x, y, z, name) => {
        if (name === 'stone' || name === 'dirt') return 0;
        if (name === 'cave_air') return Math.max(0, 15 - Math.min(x - 4, 35 - x));
        return 15;
    };
    const blockAt = (pos) => {
        const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
        const name = nameAt(x, y, z);
        if (name === null) return null;
        const b = Block.fromStateId(ids[name].defaultState, 0);
        b.position = new Vec3(x, y, z);
        b.skyLight = skyAt(x, y, z, name);
        return b;
    };
    const bot = {
        registry,
        version: '1.21.1',
        game: { minY: -64, dimension: 'overworld', gameMode: 'survival' },
        entity: { position: new Vec3(0.5, 64, 0.5), isInLava: false, effects: {} },
        entities: {},
        inventory: { items: () => [] },
        blockAt: (pos) => blockAt(pos),
        world: {
            getBlock: blockAt,
            getBlockType: (pos) => blockAt(pos)?.type ?? 0,
            getBlockStateId: (pos) => blockAt(pos)?.stateId ?? 0,
        },
        pathfinder: { bestHarvestTool: () => null, costOfFailures: () => 0 },
    };
    return bot;
}

function search(bot, movements, goal = new pf.goals.GoalBlock(40, 64, 0)) {
    movements.updateLavaAvoidance?.();
    const start = new Vec3(0, 64, 0);
    const astar = new AStar({ x: 0, y: 64, z: 0, remainingBlocks: 0, cost: 0, toBreak: [], toPlace: [] }, movements, goal, 20000, 20000);
    void start;
    return astar.compute();
}
const withOverland = (bot, m) => { m.exclusionAreasStep.push(overlandStep((x, y, z) => bot.blockAt(new Vec3(x, y, z)), true)); return m; };
const throughHill = (path) => path.some(n => n.x >= 6 && n.x <= 33 && Math.abs(n.z) <= 6 && n.y < 76);
const maxAbsZ = (path) => Math.max(...path.map(n => Math.abs(n.z)));

test('the cost of a step: nothing in the open, the most deep in a cave, a block dug from a surface wall is cheap', () => {
    const bot = makeWorld({ cave: true });
    const step = overlandStep((x, y, z) => bot.blockAt(new Vec3(x, y, z)), true);
    const at = (x, y, z) => step(bot.blockAt(new Vec3(x, y, z)));
    assert.equal(at(0, 64, 0), 0, 'open ground');
    assert.equal(at(20, 64, 0), OVERLAND.dark_step + OVERLAND.cave_air, 'deep in the cave');
    assert.ok(at(6, 64, 0) < at(12, 64, 0), 'the mouth of the cave is lighter than inside it');
    assert.equal(at(20, 64, 3), OVERLAND.dark_step, 'a block to dig deep inside the hill');
    assert.equal(at(5, 75, 3), 0, 'the top block of the hill, dug from above, sees the sky');
    // sky light not to be trusted: by the roof over the block instead
    const dark = overlandStep((x, y, z) => bot.blockAt(new Vec3(x, y, z)), false);
    assert.equal(dark(bot.blockAt(new Vec3(0, 64, 0))), 0);
    assert.equal(dark(bot.blockAt(new Vec3(20, 64, 0))), OVERLAND.dark_step + OVERLAND.cave_air);
});

test('without the weighting the search goes through the cave; with it, round the hill on open ground', () => {
    const bot = makeWorld({ cave: true });
    const plain = new pf.Movements(bot); plain.canDig = false;
    const before = search(bot, plain);
    assert.equal(before.status, 'success');
    assert.ok(throughHill(before.path), 'the unweighted search takes the cave (this test needs it to)');
    const weighted = withOverland(bot, new pf.Movements(bot)); weighted.canDig = false;
    const after = search(bot, weighted);
    assert.equal(after.status, 'success');
    assert.ok(!throughHill(after.path), 'the weighted search stays out of the hill');
    assert.ok(maxAbsZ(after.path) > 6, 'and goes round its end');
});

test('digging: the plain search digs through a ridge, the overland one walks round it, and still digs with no way round', () => {
    // a ridge 4 thick and 51 long: round it is some 25 blocks further, through it 4 moves of digging
    const ridge = { hill_x: [18, 21], hill_z: 25, half_z: 30 };
    const bot = makeWorld(ridge);
    const plain = new pf.Movements(bot);
    const before = search(bot, plain);
    assert.equal(before.status, 'success');
    assert.ok(before.path.some(n => n.toBreak.length > 0), 'with digCost 1 and no weighting it digs (this test needs it to)');
    const weighted = withOverland(bot, new pf.Movements(bot)); weighted.digCost = OVERLAND.dig_cost;
    const after = search(bot, weighted);
    assert.equal(after.status, 'success');
    assert.ok(after.path.every(n => n.toBreak.length === 0), 'nothing dug');
    assert.ok(after.path.every(n => n.x < 18 || n.x > 21 || Math.abs(n.z) > 25 || n.y > 75), 'round the end of the ridge');
    // the ridge across the whole loaded world: through it is the only way, and the plain goTo still takes it
    const walled = makeWorld({ ...ridge, hill_z: 30 });
    const fallback = withOverland(walled, new pf.Movements(walled)); fallback.digCost = OVERLAND.dig_cost;
    const forced = search(walled, fallback);
    assert.equal(forced.status, 'success');
    assert.ok(forced.path.some(n => n.toBreak.length > 0));
});

test('lead movements: no sprint, no parkour, nothing placed, a small drop, and a dig only where there is no way without, never straight down', () => {
    const bot = makeWorld({ cave: false });
    const walk = withOverland(bot, leadMovements(bot, false));
    assert.equal(walk.allowSprinting, false);
    assert.equal(walk.allowParkour, false);
    assert.equal(walk.allow1by1towers, false);
    assert.deepEqual(walk.scafoldingBlocks, []);
    assert.ok(walk.maxDropDown <= 3);
    assert.equal(walk.canDig, false);
    const round = search(bot, walk);
    assert.equal(round.status, 'success');
    assert.ok(!throughHill(round.path));
    // no way round: the walk alone finds none, the digging one goes through with every dug move two high
    const walled = makeWorld({ cave: false, hill_z: 14 });
    assert.equal(search(walled, withOverland(walled, leadMovements(walled, false))).status, 'noPath');
    const dig = withOverland(walled, leadMovements(walled, true));
    const through = search(walled, dig);
    assert.equal(through.status, 'success');
    for (const n of through.path) {
        for (const b of n.toBreak) assert.ok(b.y >= n.y || (b.x !== n.x || b.z !== n.z), 'nothing dug under the feet of a node');
    }
    // the dug way is a passage: every node has its feet and head clear once its digs are done
    const dug = new Set(through.path.flatMap(n => n.toBreak.map(b => `${b.x},${b.y},${b.z}`)));
    const open = (x, y, z) => dug.has(`${x},${y},${z}`) || walled.blockAt(new Vec3(x, y, z))?.boundingBox === 'empty';
    for (const n of through.path) assert.ok(open(n.x, n.y, n.z) && open(n.x, n.y + 1, n.z), `two high at ${n.x},${n.y},${n.z}`);
    // a dig straight down is not a move
    const neighbors = [];
    dig.getMoveDown({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);
    assert.equal(neighbors.length, 0);
});
