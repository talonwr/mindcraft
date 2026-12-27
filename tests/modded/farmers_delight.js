// The bot on a Fabric server with Farmer's Delight (a copy of Boats 'N Hoes' mods, not the real server).
//
//   node tests/modded/farmers_delight.js [--host 127.0.0.1] [--port 25581] [--handshake]
//
// Without --handshake the bot joins as a vanilla client, which Fabric API turns away unless the server exempts it
// (the bot door mod). --handshake gets past that from the client side instead (fabric_handshake.cjs), test use only.
// Needs cheats for skill_tester (op). Builds a small site in the air at y=150 and clears it afterwards.

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { Vec3 } from 'vec3';
import { connect, sleep, waitFor } from '../agent/site.js';
import * as skills from '../../src/agent/library/skills.js';
import * as world from '../../src/agent/library/world.js';
import { UNKNOWN_BLOCK } from '../../src/utils/modded_registry.js';

const require = createRequire(import.meta.url);
const argv = yargs(hideBin(process.argv))
    .option('host', { type: 'string', default: '127.0.0.1' })
    .option('port', { type: 'number', default: 25581 })
    .option('handshake', { type: 'boolean', default: false, describe: 'Answer Fabric registry sync from the client' })
    .parse();

if (argv.handshake) {
    const mc = require('minecraft-protocol');
    const fabricHandshake = require('./fabric_handshake.cjs');
    const createClient = mc.createClient;
    mc.createClient = (options) => { const client = createClient(options); fabricHandshake(client); return client; };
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

const crashes = [];
const warnings = [];
process.on('uncaughtException', err => { crashes.push(err); console.log('  uncaught:', err.stack); });
process.on('unhandledRejection', err => { crashes.push(err); console.log('  unhandled rejection:', err?.stack ?? err); });
const warn = console.warn;
console.warn = (...args) => { warnings.push(args.join(' ')); warn(...args); };

let bot;
await check('joins the modded server', async () => {
    bot = await connect({ host: argv.host, port: argv.port, name: 'skill_tester' });
});
if (!bot) {
    console.log('\nCould not join, nothing else to test.');
    process.exit(1);
}
bot._client.on('error', err => warnings.push('client error: ' + err.message));
// a packet that fails to parse is dropped with only a stack trace printed: note which one it was
{
    const deserializer = bot._client.deserializer;
    const parse = deserializer.parsePacketBuffer.bind(deserializer);
    const names = bot.registry.protocol?.play?.toClient?.types?.packet?.[1]?.[0]?.type?.[1]?.mappings ?? {};
    deserializer.parsePacketBuffer = (buffer) => {
        try { return parse(buffer); } catch (err) {
            let id = null;
            try { id = buffer[0]; } catch { /* empty */ }
            warnings.push(`PartialRead: ${bot._client.state} packet ${id} ${names['0x' + id?.toString(16).padStart(2, '0')] ?? ''} (${buffer.length} bytes): ${err.message.slice(0, 100)}`);
            throw err;
        }
    };
}
const cmd = async (c) => { bot.chat(c.startsWith('/') ? c : '/' + c); await sleep(150); };

const o = new Vec3(Math.floor(bot.entity.position.x) + 40, 150, Math.floor(bot.entity.position.z));
await cmd(`tp @s ${o.x + 2} ${o.y + 3} ${o.z + 8}`);
await sleep(2000);
await cmd(`fill ${o.x - 1} ${o.y} ${o.z - 1} ${o.x + 16} ${o.y + 5} ${o.z + 16} air`);
await cmd(`fill ${o.x} ${o.y - 1} ${o.z} ${o.x + 15} ${o.y - 1} ${o.z + 15} stone`);
await cmd(`fill ${o.x + 8} ${o.y} ${o.z} ${o.x + 8} ${o.y + 2} ${o.z + 12} farmersdelight:cabbage_crate`);
await cmd(`fill ${o.x + 9} ${o.y} ${o.z} ${o.x + 9} ${o.y + 2} ${o.z + 12} farmersdelight:rice_bale`);
await cmd(`setblock ${o.x + 4} ${o.y} ${o.z + 2} farmersdelight:stove`);
await cmd(`setblock ${o.x + 4} ${o.y + 1} ${o.z + 2} farmersdelight:cooking_pot`);
await cmd(`setblock ${o.x + 5} ${o.y} ${o.z + 3} farmersdelight:cutting_board`);
await cmd(`setblock ${o.x + 4} ${o.y - 1} ${o.z + 12} farmersdelight:rich_soil_farmland`);
await cmd(`setblock ${o.x + 4} ${o.y} ${o.z + 12} farmersdelight:budding_tomatoes`);
await cmd(`setblock ${o.x + 6} ${o.y} ${o.z + 3} minecraft:oak_planks`);
await cmd(`setblock ${o.x + 6} ${o.y} ${o.z + 4} minecraft:copper_block`);
await cmd(`tp @s ${o.x + 2} ${o.y} ${o.z + 8}`);
await sleep(1500);
bot.chat('/gamemode survival');
await waitFor(() => bot.game.gameMode === 'survival', 3000);

console.log("\nFarmer's Delight blocks and items:");

await check('vanilla blocks keep their ids on the modded server', async () => {
    assert.equal(bot.blockAt(o.offset(6, 0, 3))?.name, 'oak_planks');
    assert.equal(bot.blockAt(o.offset(6, 0, 4))?.name, 'copper_block');
    assert.equal(bot.blockAt(o.offset(2, -1, 8))?.name, 'stone');
});

await check("Farmer's Delight blocks are unknown_block: solid, cannot be dug", async () => {
    for (const p of [[8, 0, 5], [9, 1, 5], [4, 0, 2], [4, 1, 2], [5, 0, 3], [4, -1, 12], [4, 0, 12]]) {
        const b = bot.blockAt(o.offset(...p));
        assert.ok(b, `no block at ${p}`);
        assert.equal(b.name, UNKNOWN_BLOCK, `block at ${p} is ${b.name} (state ${b.stateId})`);
        assert.equal(b.boundingBox, 'block');
        assert.equal(b.diggable, false);
    }
});

await check('goToPosition goes round a wall of crates and bales and digs none', async () => {
    await skills.goToPosition(bot, o.x + 13, o.y, o.z + 8, 1);
    const p = bot.entity.position;
    assert.ok(p.distanceTo(o.offset(13.5, 0, 8.5)) < 2.5, `ended at ${p}. Output: ${bot.output}`);
    assert.equal(bot.blockAt(o.offset(8, 0, 8)).name, UNKNOWN_BLOCK);
});

await check("Farmer's Delight items are unnamed (unknown) items, vanilla items keep their names", async () => {
    await cmd('clear @s');
    for (const item of ['farmersdelight:tomato 3', 'farmersdelight:cabbage 2', 'farmersdelight:flint_knife 1', 'farmersdelight:cooking_pot 1', 'farmersdelight:hamburger 2', 'minecraft:bread 4', 'minecraft:iron_sword 1']) {
        await cmd(`give @s ${item}`);
    }
    await waitFor(() => bot.inventory.items().length >= 7, 5000, 'the items');
    const names = bot.inventory.items().map(i => `${i.name}x${i.count}`);
    const counts = world.getInventoryCounts(bot);
    assert.equal(counts.bread, 4, names.join(', '));
    assert.equal(counts.iron_sword, 1, names.join(', '));
    assert.equal(bot.inventory.items().filter(i => i.name === 'unknown').length, 5, names.join(', '));
});

await check('it can drop the unknown items and pick them up again', async () => {
    const had = bot.inventory.items().filter(i => i.name === 'unknown').reduce((n, i) => n + i.count, 0);
    await skills.discard(bot, 'unknown', -1);
    await sleep(500);
    assert.ok(!bot.inventory.items().some(i => i.name === 'unknown'), 'still has unknown items');
    await sleep(2500);
    await skills.pickupNearbyItems(bot);
    await sleep(1000);
    const back = bot.inventory.items().filter(i => i.name === 'unknown').reduce((n, i) => n + i.count, 0);
    assert.equal(back, had, `has ${back} of ${had} back`);
});

await check('fights a zombie next to the kitchen', async () => {
    await cmd('difficulty easy');
    await skills.equip(bot, 'iron_sword');
    await cmd(`summon zombie ${o.x + 13} ${o.y} ${o.z + 4} {PersistenceRequired:1b}`);
    await waitFor(() => Object.values(bot.entities).some(e => e.name === 'zombie'), 4000, 'the zombie');
    await skills.attackNearest(bot, 'zombie', true);
    await sleep(500);
    assert.ok(!Object.values(bot.entities).some(e => e.name === 'zombie' && e.position.distanceTo(bot.entity.position) < 16), 'zombie still alive');
});

await check('nothing threw, no packet failed to parse, still in the game', async () => {
    assert.equal(crashes.length, 0, crashes.map(e => e.message).join('; '));
    const parse = warnings.filter(w => /PartialRead|client error|Chunk size|deserializ/i.test(w));
    assert.equal(parse.length, 0, parse.slice(0, 3).join(' | '));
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
