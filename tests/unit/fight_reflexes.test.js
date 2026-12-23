// (red) The fight reflexes after the deaths of 2026-12-22: which mobs the bot strikes of its own accord (mobs.isFoe),
// which weapon it takes (skills.bestWeapon / hasMeleeWeapon), which mobs shoot (skills.isRangedMob), and whom it
// stands up for (combat.friendUnderAttack). No server: made-up bots and entities, real game data for 1.21.11.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'module';
import { Vec3 } from 'vec3';
import { watchAggro, isFoe, isHostile, noteFoe, attackerOf, isCalmSpider } from '../../src/agent/library/mobs.js';
import { bestWeapon, hasMeleeWeapon, holdsBestWeapon, weaponWorth, isRangedMob, outmatched } from '../../src/agent/library/skills.js';
import { friendUnderAttack } from '../../src/agent/combat.js';

const require = createRequire(import.meta.url);
const Item = require('prismarine-item')('1.21.11');
const data = require('minecraft-data')('1.21.11');

let next_id = 100;
const bots = [];
after(() => { for (const bot of bots) bot.emit('end'); }); // watchAggro's timer
function mob(name, x = 2, z = 0, extra = {}) {
    const type = data.entitiesByName[name]?.type ?? 'mob';
    return { id: next_id++, name, type, position: new Vec3(x, 64, z), metadata: [], height: 1.9, isValid: true, ...extra };
}
function item(name, enchants = null, slot = 36) {
    const it = enchants
        ? Item.fromNotch({ itemCount: 1, itemId: data.itemsByName[name].id, addedComponentCount: 1, removedComponentCount: 0, removeComponents: [],
            components: [{ type: 'enchantments', data: { enchantments: Object.entries(enchants).map(([n, level]) => ({ id: data.enchantmentsByName[n].id, level })) } }] })
        : new Item(data.itemsByName[name].id, 1);
    it.slot = slot;
    return it;
}
function fakeBot(items = [], { offhand = null, held = null } = {}) {
    const bot = new EventEmitter();
    bots.push(bot);
    bot.username = 'RED';
    bot.entity = { id: 1, type: 'player', username: 'RED', position: new Vec3(0, 64, 0) };
    bot.entities = { 1: bot.entity };
    bot.players = { RED: { entity: bot.entity } };
    bot.health = 20;
    bot.time = { timeOfDay: 18000 };
    const slots = new Array(46).fill(null);
    for (const it of items) slots[it.slot] = it;
    if (offhand) { offhand.slot = 45; slots[45] = offhand; }
    bot.inventory = { slots, items: () => slots.slice(9, 45).filter(Boolean), selectedItem: null };
    bot.heldItem = held;
    bot.modes = { behavior_log: '', isOn: () => true };
    return bot;
}
function addEntity(bot, entity) { bot.entities[entity.id] = entity; return entity; }

// ---- 1) neutral mobs are not struck of the bot's own accord ----

test('an angry enderman is an enemy to keep away from, but not one to strike until it has hurt the bot', () => {
    const bot = fakeBot();
    watchAggro(bot);
    const enderman = mob('enderman');
    enderman.metadata[17] = true; // "creepy": angry, with someone
    assert.equal(isHostile(enderman), true);
    assert.equal(isFoe(enderman), false, 'a hit in passing would turn it on the bot');
    bot.emit('entityHurt', bot.entity, enderman);
    assert.equal(isFoe(enderman), true, 'once it has hurt the bot it is fought');
});

test('neutral mobs and golems charging (aggressive flag) are not foes; hostile ones are', () => {
    const bot = fakeBot();
    watchAggro(bot);
    for (const name of ['zombified_piglin', 'piglin', 'wolf', 'bee', 'polar_bear', 'llama', 'panda', 'dolphin', 'iron_golem']) {
        const m = mob(name);
        m.metadata[15] = 4;
        bot.emit('entityUpdate', m);
        assert.equal(isFoe(m), false, name);
    }
    for (const name of ['zombie', 'husk', 'skeleton', 'creeper', 'drowned', 'witch', 'pillager', 'cave_spider']) assert.equal(isFoe(mob(name)), true, name);
    const told = mob('zombified_piglin');
    noteFoe(told, 60000); // the bot was told to attack it
    assert.equal(isFoe(told), true);
});

test('a spider in daylight under the open sky is left alone; at night it is a foe', () => {
    const bot = fakeBot();
    watchAggro(bot);
    bot.world = { getSkyLight: () => 15 };
    const spider = mob('spider');
    bot.time.timeOfDay = 6000;
    assert.equal(isCalmSpider(spider, bot), true);
    assert.equal(isFoe(spider), false);
    bot.time.timeOfDay = 18000;
    assert.equal(isFoe(spider), true);
    bot.time.timeOfDay = 6000;
    bot.world = { getSkyLight: () => 2 }; // in a cave by day
    assert.equal(isFoe(spider), true);
});

// ---- 3) and 4) weapons ----

test('the best weapon: a sword before an axe, by material, netherite and copper included, enchantments counted', () => {
    const bot = fakeBot([item('netherite_axe', null, 9), item('stone_sword', null, 10), item('diamond_pickaxe', null, 36), item('golden_carrot', null, 37)]);
    assert.equal(bestWeapon(bot).name, 'stone_sword');
    const bot2 = fakeBot([item('diamond_sword', null, 9), item('netherite_sword', null, 10), item('iron_sword', null, 11)]);
    assert.equal(bestWeapon(bot2).name, 'netherite_sword');
    const sharp = item('diamond_sword', { sharpness: 5 }, 12);
    const bot3 = fakeBot([item('netherite_sword', null, 9), sharp]);
    assert.ok(weaponWorth(sharp) > weaponWorth(item('netherite_sword')));
    assert.equal(bestWeapon(bot3), sharp, 'diamond sharpness V hits harder than plain netherite');
    const bot4 = fakeBot([item('copper_sword', null, 9), item('stone_sword', null, 10)]);
    assert.equal(bestWeapon(bot4).name, 'copper_sword', 'a copper sword counts (it was worth nothing)');
    const bot5 = fakeBot([item('diamond_pickaxe', null, 9), item('bow', null, 10)]);
    assert.equal(bestWeapon(bot5).name, 'diamond_pickaxe', 'a tool when there is nothing else');
    assert.equal(bestWeapon(bot5, false), null);
    const bot6 = fakeBot([item('trident', null, 9), item('diamond_pickaxe', null, 10)]);
    assert.equal(bestWeapon(bot6).name, 'trident');
});

test('smite is counted against the undead it is for', () => {
    const smite = item('iron_sword', { smite: 5 }, 9);
    const plain = item('diamond_sword', null, 10);
    const bot = fakeBot([smite, plain]);
    assert.equal(bestWeapon(bot, true, mob('zombie')), smite);
    assert.equal(bestWeapon(bot, true, mob('spider')), plain);
});

test('a sword is seen however it is held: netherite, enchanted, in the hand, in the off hand, on the cursor', () => {
    assert.equal(hasMeleeWeapon(fakeBot([item('netherite_sword', { sharpness: 5, unbreaking: 3, mending: 1 }, 36)])), true);
    assert.equal(hasMeleeWeapon(fakeBot([], { offhand: item('diamond_sword') })), true, 'off hand');
    const cursor = fakeBot([item('dirt', null, 36)]);
    assert.equal(hasMeleeWeapon(cursor), false);
    cursor.inventory.selectedItem = item('iron_sword');
    assert.equal(hasMeleeWeapon(cursor), true, 'cursor');
    assert.equal(hasMeleeWeapon(fakeBot([item('diamond_pickaxe', null, 36), item('bow', null, 37), item('golden_carrot', null, 38)])), false);
    // and with one, a spider or an archer is never "nothing to fight with"
    const armed = fakeBot([item('netherite_sword', { sharpness: 5 }, 36)]);
    armed.entities = {};
    assert.equal(outmatched(armed, mob('spider')), false);
    assert.equal(outmatched(armed, mob('skeleton')), false);
});

test('a pickaxe, a carrot or a bow in hand is not the best weapon; a worse sword is not either', () => {
    const sword = item('diamond_sword', null, 37);
    const pick = item('diamond_pickaxe', null, 36);
    const bot = fakeBot([pick, sword, item('golden_carrot', null, 38), item('bow', null, 39)], { held: pick });
    assert.equal(holdsBestWeapon(bot), false);
    bot.heldItem = bot.inventory.slots[38];
    assert.equal(holdsBestWeapon(bot), false);
    bot.heldItem = sword;
    assert.equal(holdsBestWeapon(bot), true);
    const wood = item('wooden_sword', null, 36);
    const bot2 = fakeBot([wood, item('netherite_sword', null, 37)], { held: wood });
    assert.equal(holdsBestWeapon(bot2), false, 'a wooden sword in hand while a netherite one is carried');
});

test('a drowned shoots only with a trident in hand', () => {
    assert.equal(isRangedMob(mob('drowned')), false);
    assert.equal(isRangedMob(mob('drowned', 2, 0, { heldItem: { name: 'trident' } })), true);
    assert.equal(isRangedMob(mob('drowned', 2, 0, { equipment: [null, { name: 'trident' }] })), true);
    assert.equal(isRangedMob(mob('skeleton')), true);
    assert.equal(isRangedMob(mob('zombie')), false);
});

// ---- 2) standing up for a player ----

const walk = () => Promise.resolve(true); // a short walk to wherever the mob is

function scene() {
    const bot = fakeBot([item('diamond_sword', null, 36)]);
    watchAggro(bot);
    const talon = { id: 2, type: 'player', username: 'talonwr', position: new Vec3(8, 64, 0), metadata: [] };
    bot.entities[2] = talon;
    bot.players.talonwr = { entity: talon };
    bot.blockAt = () => null;
    return { agent: { bot }, bot, talon };
}

test('a zombie that hits the player is found, a calm one is not', async () => {
    const { agent, bot, talon } = scene();
    const zombie = addEntity(bot, mob('zombie', 9, 0));
    assert.equal(await friendUnderAttack(agent, 16, walk), null, 'a zombie standing by');
    bot.emit('entityHurt', talon, zombie);
    assert.equal(attackerOf(zombie), 'talonwr');
    const found = await friendUnderAttack(agent, 16, walk);
    assert.equal(found?.mob, zombie);
    assert.equal(found?.player, 'talonwr');
});

test('a zombie charging at the player within 3 blocks is found before it lands a blow', async () => {
    const { agent, bot } = scene();
    const zombie = addEntity(bot, mob('zombie', 9.5, 1));
    zombie.metadata[15] = 4;
    assert.equal((await friendUnderAttack(agent, 16, walk))?.mob, zombie);
});

test('not for a creeper, a calm neutral mob, a player 20 blocks off, or a badly hurt bot', async () => {
    const { agent, bot, talon } = scene();
    const creeper = addEntity(bot, mob('creeper', 9, 0));
    bot.emit('entityHurt', talon, creeper);
    const pigman = addEntity(bot, mob('zombified_piglin', 9, 1));
    pigman.metadata[15] = 4;
    bot.emit('entityHurt', talon, pigman);
    assert.equal(await friendUnderAttack(agent, 16, walk), null);
    const zombie = addEntity(bot, mob('zombie', 9, -1));
    bot.emit('entityHurt', talon, zombie);
    bot.health = 6;
    assert.equal(await friendUnderAttack(agent, 16, walk), null, 'too hurt');
    bot.health = 20;
    talon.position = new Vec3(20, 64, 0);
    zombie.position = new Vec3(20, 64, 1);
    assert.equal(await friendUnderAttack(agent, 16, walk), null, 'too far');
});
