// Does the bot cope with blocks and items its game data does not know, like a modded server's (Farmer's Delight)?
//
// A vanilla server can show this: the test hides the newest vanilla blocks and items from the bot's data before it
// joins, so they arrive with ids past the last one it knows, the way a Fabric server numbers a mod's blocks and
// items after the vanilla ones. Then it puts those blocks in the bot's way and gives it those items.
//
//   node tests/modded/unknown_registry.js [--host 127.0.0.1] [--port 25580] [--mc 26.3]
//
// Needs a server with cheats for skill_tester (op). Builds a small site in the air at y=150 and clears it afterwards.

import assert from 'node:assert/strict';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';
import settings from '../../settings.js';
import { connect, sleep, waitFor } from '../agent/site.js';
import * as skills from '../../src/agent/library/skills.js';
import * as world from '../../src/agent/library/world.js';
import { UNKNOWN_BLOCK } from '../../src/utils/modded_registry.js';

const argv = yargs(hideBin(process.argv))
    .option('host', { type: 'string', default: '127.0.0.1' })
    .option('port', { type: 'number', default: 25580 })
    .option('mc', { type: 'string', default: '26.3', describe: 'Minecraft version of the server' })
    .parse();

// the newest blocks and items of 26.3, hidden from the bot: from crafter on, and from trial_spawner's item on
const FIRST_HIDDEN_BLOCK = 'crafter';
const FIRST_HIDDEN_ITEM = 'trial_spawner';

/** Takes the blocks from `firstBlock` on and the items from `firstItem` on out of a minecraft-data object. */
function hideNewest(mcdata, firstBlock, firstItem) {
    const cutBlock = mcdata.blocksByName[firstBlock];
    const cutItem = mcdata.itemsByName[firstItem];
    const hidden = { blocks: [], items: [] };
    for (const block of mcdata.blocksArray.filter(b => b.id >= cutBlock.id)) {
        hidden.blocks.push(block.name);
        delete mcdata.blocks[block.id];
        delete mcdata.blocksByName[block.name];
        for (let s = block.minStateId; s <= block.maxStateId; s++) delete mcdata.blocksByStateId[s];
    }
    mcdata.blocksArray.splice(mcdata.blocksArray.findIndex(b => b.id >= cutBlock.id));
    for (const item of mcdata.itemsArray.filter(i => i.id >= cutItem.id)) {
        hidden.items.push(item.name);
        delete mcdata.items[item.id];
        delete mcdata.itemsByName[item.name];
    }
    mcdata.itemsArray.splice(mcdata.itemsArray.findIndex(i => i.id >= cutItem.id));
    return hidden;
}

const results = [];
async function check(name, run) {
    const start = Date.now();
    try {
        await run();
        results.push(true);
        console.log(`  pass  ${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    } catch (err) {
        results.push(false);
        console.log(`  FAIL  ${name}\n        ${String(err.message).split('\n').join('\n        ')}`);
    }
}

const hidden = hideNewest(minecraftData(argv.mc), FIRST_HIDDEN_BLOCK, FIRST_HIDDEN_ITEM);
console.log(`Hidden from the bot: ${hidden.blocks.length} blocks (${hidden.blocks.slice(0, 4).join(', ')}, ...), ${hidden.items.length} items (${hidden.items.join(', ')})`);

const crashes = [];
process.on('uncaughtException', err => { crashes.push(err); console.log('  uncaught:', err.stack); });
process.on('unhandledRejection', err => { crashes.push(err); console.log('  unhandled rejection:', err?.stack ?? err); });

const bot = await connect({ host: argv.host, port: argv.port, name: 'skill_tester' });
const cmd = async (c) => { bot.chat(c.startsWith('/') ? c : '/' + c); await sleep(150); };

// a 16 x 16 floor at y=150, the bot at its west edge, a wall of hidden blocks across the middle with a gap at the north end
const o = new Vec3(Math.floor(bot.entity.position.x) + 40, 150, Math.floor(bot.entity.position.z));
await cmd(`tp @s ${o.x + 2} ${o.y + 3} ${o.z + 8}`);
await sleep(1500);
await cmd(`fill ${o.x - 1} ${o.y} ${o.z - 1} ${o.x + 16} ${o.y + 5} ${o.z + 16} air`);
await cmd(`fill ${o.x} ${o.y - 1} ${o.z} ${o.x + 15} ${o.y - 1} ${o.z + 15} stone`);
await cmd(`fill ${o.x + 8} ${o.y} ${o.z} ${o.x + 8} ${o.y + 2} ${o.z + 12} heavy_core`); // not full height for a vanilla player: 0.5 high
await cmd(`fill ${o.x + 9} ${o.y} ${o.z} ${o.x + 9} ${o.y + 2} ${o.z + 12} pale_moss_block`);
await cmd(`setblock ${o.x + 4} ${o.y} ${o.z + 3} crafter`);
await cmd(`setblock ${o.x + 4} ${o.y} ${o.z + 5} vault`);
await cmd(`setblock ${o.x + 5} ${o.y} ${o.z + 9} firefly_bush`);
await cmd(`tp @s ${o.x + 2} ${o.y} ${o.z + 8}`);
await sleep(1500);
bot.chat('/gamemode survival');
await waitFor(() => bot.game.gameMode === 'survival', 3000);
await cmd('effect give @s minecraft:resistance 300 255 true');

console.log('\nUnknown (hidden) blocks and items:');

await check('a hidden block is unknown_block: solid, full cube, cannot be dug', async () => {
    for (const p of [[8, 0, 5], [9, 1, 5], [4, 0, 3], [4, 0, 5], [5, 0, 9]]) {
        const b = bot.blockAt(o.offset(...p));
        assert.ok(b, `no block at ${p}`);
        assert.equal(b.name, UNKNOWN_BLOCK, `block at ${p} is ${b.name}`);
        assert.equal(b.boundingBox, 'block');
        assert.deepEqual(b.shapes, [[0, 0, 0, 1, 1, 1]]);
        assert.equal(b.diggable, false);
        assert.ok(b.stateId > 35458, `state ${b.stateId}`);
    }
});

await check('the nearby block list names unknown_block and does not fail', async () => {
    const types = world.getNearbyBlockTypes(bot, 16);
    assert.ok(types.includes(UNKNOWN_BLOCK), `got ${types.join(', ')}`);
});

await check('physics: walking into the wall stops at it, as at a solid block', async () => {
    bot.lookAt(o.offset(9, 1.6, 8.5), true);
    bot.setControlState('forward', true);
    await sleep(2500);
    bot.setControlState('forward', false);
    await sleep(300);
    const x = bot.entity.position.x;
    assert.ok(x < o.x + 8, `bot got to x=${x.toFixed(2)}, the wall is at ${o.x + 8}`);
    assert.ok(x > o.x + 7, `bot stopped at x=${x.toFixed(2)}, short of the wall at ${o.x + 8}`);
});

await check('goToPosition goes round the wall of unknown blocks, not through or over it, and digs none', async () => {
    const before = bot.blockAt(o.offset(8, 0, 8)).stateId;
    await skills.goToPosition(bot, o.x + 13, o.y, o.z + 8, 1);
    const p = bot.entity.position;
    assert.ok(p.distanceTo(o.offset(13.5, 0, 8.5)) < 2.5, `ended at ${p}. Output: ${bot.output}`);
    assert.equal(bot.blockAt(o.offset(8, 0, 8)).stateId, before, 'the wall was changed');
    assert.equal(bot.blockAt(o.offset(8, 0, 8)).name, UNKNOWN_BLOCK);
});

await check('goToPosition gives up cleanly when unknown blocks wall the goal off', async () => {
    await cmd(`fill ${o.x + 8} ${o.y} ${o.z + 13} ${o.x + 9} ${o.y + 2} ${o.z + 15} vault`);
    await cmd(`fill ${o.x + 7} ${o.y + 3} ${o.z} ${o.x + 10} ${o.y + 3} ${o.z + 15} vault`);
    await sleep(500);
    bot.output = '';
    await skills.goToPosition(bot, o.x + 2, o.y, o.z + 8, 1);
    assert.ok(bot.entity.position.x > o.x + 9, `got through to ${bot.entity.position}`);
    assert.equal(bot.blockAt(o.offset(8, 0, 14)).name, UNKNOWN_BLOCK);
});

await check('breakBlockAt refuses an unknown block without failing', async () => {
    const ok = await skills.breakBlockAt(bot, o.x + 9, o.y, o.z + 8);
    assert.equal(ok, false, `breakBlockAt said ${ok}. Output: ${bot.output}`);
    assert.equal(bot.blockAt(o.offset(9, 0, 8)).name, UNKNOWN_BLOCK);
});

await check('hidden items show as unnamed (unknown) items in the inventory', async () => {
    await cmd('clear @s');
    await cmd('give @s minecraft:trial_key 3');
    await cmd('give @s minecraft:ominous_bottle 2');
    await cmd('give @s minecraft:bread 4');
    await waitFor(() => bot.inventory.items().length >= 3, 4000, 'the items');
    const names = bot.inventory.items().map(i => `${i.name}x${i.count}`);
    assert.ok(names.filter(n => n.startsWith('unknown')).length === 2, `got ${names.join(', ')}`);
    const counts = world.getInventoryCounts(bot);
    assert.equal(counts.bread, 4);
    assert.ok(counts.unknown >= 3, JSON.stringify(counts));
});

await check('it can drop the unknown items and pick them up again', async () => {
    await skills.discard(bot, 'unknown', -1);
    await sleep(500);
    assert.ok(!bot.inventory.items().some(i => i.name === 'unknown'), 'still has unknown items');
    const drops = Object.values(bot.entities).filter(e => e.name === 'item' && e.position.distanceTo(bot.entity.position) < 6);
    assert.ok(drops.length >= 1, 'no dropped item entities seen');
    await sleep(2500); // pickup delay
    await skills.pickupNearbyItems(bot);
    await sleep(1000);
    const unknown = bot.inventory.items().filter(i => i.name === 'unknown').reduce((n, i) => n + i.count, 0);
    assert.equal(unknown, 5, `has ${unknown} unknown items back`);
});

await check('a hidden block placed and broken next to the bot updates without a crash', async () => {
    await cmd(`setblock ${o.x + 12} ${o.y} ${o.z + 6} crafter`);
    await waitFor(() => bot.blockAt(o.offset(12, 0, 6))?.name === UNKNOWN_BLOCK, 3000, 'the crafter to show');
    await cmd(`setblock ${o.x + 12} ${o.y} ${o.z + 6} air`);
    await waitFor(() => bot.blockAt(o.offset(12, 0, 6))?.name === 'air', 3000, 'the crafter to go');
});

await check('nothing threw while the bot was among unknown blocks and items', async () => {
    assert.equal(crashes.length, 0, crashes.map(e => e.message).join('; '));
    assert.ok(bot.entity && bot._client.state === 'play', 'bot is no longer in the game');
});

await cmd('gamemode creative');
await cmd(`fill ${o.x - 1} ${o.y - 1} ${o.z - 1} ${o.x + 16} ${o.y + 5} ${o.z + 16} air`);
await sleep(500);
const passed = results.filter(Boolean).length;
console.log(`\n${passed} of ${results.length} passed.`);
bot.quit();
await sleep(500);
process.exit(passed === results.length ? 0 : 1);
