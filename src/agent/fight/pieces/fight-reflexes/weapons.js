// (lab) fight-reflexes, tactics.best_weapon v2: the best weapon on every swing. Ported from the live RED (mindcraft
// commit 4ce1452, 2026-12-22: RED fought a skeleton to his death with a pickaxe in hand).
// v1 (skills.js bestWeapon / equipHighestAttack / hasMeleeWeapon / weaponInHand) sorts only swords and axes by a
// worth table with no copper and no enchantments, sees only the inventory (not the off hand or the cursor), takes a
// weapon for a swing only when the hand holds no sword or axe at all, and leaves the hand alone while the pathfinder
// digs. v2:
//   - bestWeapon ranks by kind first (sword > axe > trident / mace / spear > tools), then by damage a second with
//     material (copper and netherite too) and enchantments (sharpness; smite / bane / impaling against their target;
//     fire aspect); one about to break is the last of its kind
//   - hasMeleeWeapon sees a trident, mace or spear, and a weapon in the off hand, the main hand or on the cursor
//   - weaponInHand takes the best weapon before every fight swing, calling off a dig for it (only a block being
//     placed under the bot keeps the hand)
//   - the fight's chase makes digging dear (each dig takes the weapon out of the hand)
//   - a strike in passing and the start of a fight plan take the best weapon for that target
import pf from 'mineflayer-pathfinder';

// Damage and swings a second, Java 1.21.
const TIERS = ['wooden', 'golden', 'stone', 'copper', 'iron', 'diamond', 'netherite'];
const WEAPON_HIT = {
    sword:   { damage: [4, 4, 5, 5, 6, 7, 8],   speed: [1.6, 1.6, 1.6, 1.6, 1.6, 1.6, 1.6] },
    axe:     { damage: [7, 7, 9, 9, 9, 9, 10],  speed: [0.8, 1, 0.8, 0.8, 0.9, 1, 1] },
    spear:   { damage: [1, 1, 2, 2, 3, 4, 5],   speed: [1.5, 1.5, 1.4, 1.4, 1.3, 1.2, 1.1] },
    pickaxe: { damage: [2, 2, 3, 3, 4, 5, 6],   speed: [1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2] },
    shovel:  { damage: [2.5, 2.5, 3.5, 3.5, 4.5, 5.5, 6.5], speed: [1, 1, 1, 1, 1, 1, 1] },
    hoe:     { damage: [1, 1, 1, 1, 1, 1, 1],   speed: [1, 1, 2, 2, 3, 4, 4] },
};
const SINGLE_WEAPONS = { trident: { damage: 9, speed: 1.1 }, mace: { damage: 6, speed: 0.6 } };
const WEAPON_RANK = { sword: 3, axe: 2, trident: 1, mace: 1, spear: 1, pickaxe: 0, shovel: 0, hoe: 0 };
const UNDEAD = new Set(['zombie', 'husk', 'drowned', 'zombie_villager', 'zombified_piglin', 'skeleton', 'stray', 'bogged', 'wither_skeleton', 'wither', 'phantom', 'zoglin', 'skeleton_horse', 'zombie_horse']);
const ARTHROPODS = new Set(['spider', 'cave_spider', 'silverfish', 'endermite', 'bee']);

/** The kind of weapon an item is ('sword', 'axe', 'trident', 'mace', 'spear', 'pickaxe', 'shovel', 'hoe'), or null. */
export function weaponKind(item) {
    const name = item?.name;
    if (typeof name !== 'string') return null;
    if (SINGLE_WEAPONS[name]) return name;
    const kind = name.split('_').pop();
    return WEAPON_HIT[kind] && TIERS.includes(name.split('_')[0]) ? kind : null;
}

/** The enchantments on an item as { name: level }, whatever the version keeps them in (NBT or 1.21 components). */
export function enchantLevels(item) {
    const levels = {};
    let list = [];
    try { list = item?.enchants ?? []; } catch (err) { list = []; }
    if (!list.length) {
        // straight from the 1.21 components, should prismarine-item not read them
        try {
            const found = (item?.components ?? []).find(c => c?.type === 'enchantments');
            const registry = item?.registry ?? null;
            list = (found?.data?.enchantments ?? []).map(e => ({ name: registry?.enchantments?.[e.id]?.name ?? e.id, lvl: e.level }));
        } catch (err) { list = []; }
    }
    for (const e of list) {
        const name = String(e?.name ?? '').replace(/^minecraft:/, '');
        if (name) levels[name] = Math.max(levels[name] ?? 0, Number(e.lvl ?? e.level ?? 0) || 0);
    }
    return levels;
}

/** What a weapon is worth against a mob (or any mob, with none): damage a second at full strength, enchantments in. */
export function weaponWorth(item, target = null) {
    const kind = weaponKind(item);
    if (!kind) return 0;
    let damage, speed;
    if (SINGLE_WEAPONS[kind]) ({ damage, speed } = SINGLE_WEAPONS[kind]);
    else {
        const tier = TIERS.indexOf(item.name.split('_')[0]);
        damage = WEAPON_HIT[kind].damage[tier];
        speed = WEAPON_HIT[kind].speed[tier];
    }
    const ench = enchantLevels(item);
    if (ench.sharpness) damage += 0.5 * ench.sharpness + 0.5;
    if (ench.smite) damage += target ? (UNDEAD.has(target.name) ? 2.5 * ench.smite : 0) : 0.1 * ench.smite;
    if (ench.bane_of_arthropods) damage += target ? (ARTHROPODS.has(target.name) ? 2.5 * ench.bane_of_arthropods : 0) : 0.1 * ench.bane_of_arthropods;
    if (ench.impaling && kind === 'trident') damage += target ? (target.name === 'drowned' || target.name === 'guardian' ? 2.5 * ench.impaling : 0) : 0.1 * ench.impaling;
    if (ench.fire_aspect) damage += 0.5 * ench.fire_aspect;
    // one about to break is the last choice of its kind
    const max = item.maxDurability ?? 0, used = item.durabilityUsed ?? 0;
    const breaking = max > 0 && max - used <= 1 ? 0.5 : 1;
    return damage * speed * breaking;
}

/** The items to choose a weapon from: the inventory and the off hand (a sword put there was never seen). */
function weaponCandidates(bot) {
    const items = bot.inventory.items().slice();
    const off = bot.inventory.slots?.[45];
    if (off && !items.includes(off)) items.push(off);
    return items;
}

/**
 * The best thing in the inventory to hit with: the best sword, else the best axe, else a trident, a mace or a spear,
 * and with tools (the default) else the best pickaxe, shovel or hoe. A target counts the enchantments meant for it.
 */
export function bestWeapon(bot, tools = true, target = null) {
    let best = null, best_rank = -1, best_worth = 0;
    for (const item of weaponCandidates(bot)) {
        const kind = weaponKind(item);
        if (!kind) continue;
        const rank = WEAPON_RANK[kind];
        if (rank === 0 && !tools) continue;
        const worth = weaponWorth(item, target);
        if (worth <= 0) continue;
        if (rank > best_rank || (rank === best_rank && worth > best_worth)) { best = item; best_rank = rank; best_worth = worth; }
    }
    return best;
}

/** True when the main hand holds the best weapon there is (by kind and worth): nothing better to take. */
export function holdsBestWeapon(bot, target = null) {
    const best = bestWeapon(bot, true, target);
    if (!best) return true;
    const held = bot.heldItem;
    if (!held) return false;
    if (held === best) return true;
    const kind = weaponKind(held);
    return !!kind && WEAPON_RANK[kind] === WEAPON_RANK[weaponKind(best)] && weaponWorth(held, target) >= weaponWorth(best, target);
}

/** Takes the best weapon in hand (bestWeapon). True when it is in hand after. */
export async function equipHighestAttack(bot, target = null) {
    if (holdsBestWeapon(bot, target)) return true;
    const weapon = bestWeapon(bot, true, target);
    if (!weapon) return false;
    await bot.equip(weapon, 'hand');
    return holdsBestWeapon(bot, target);
}

/** A weapon to fight with by hand: a sword, an axe, a trident, a mace or a spear, in the inventory, either hand or on the cursor. */
export function hasMeleeWeapon(bot) {
    const melee = (item) => (WEAPON_RANK[weaponKind(item)] ?? 0) > 0;
    return weaponCandidates(bot).some(melee) || melee(bot.heldItem) || melee(bot.inventory.selectedItem);
}

/**
 * Before every swing of a fight: the best weapon in hand (not just any sword or axe). A dig is called off for it
 * (the pathfinder starts it again after); only a block being placed under the bot keeps the hand, a bridge would
 * end in a fall. True when the best weapon is in hand.
 */
export async function weaponInHand(bot, target = null) {
    if (holdsBestWeapon(bot, target)) return true;
    if (bot.pathfinder?.isBuilding?.()) return false;
    if (bot.targetDigBlock) { try { bot.stopDigging(); } catch (err) {/* it ended already */} }
    try { return await equipHighestAttack(bot, target); } catch (err) { return false; /* the hand is busy: next swing */ }
}

/** The fight's chase (meleeFight's GoalFollow): digging is dear on the way to an enemy. */
export function chaseMovements(bot) {
    const chase = new pf.Movements(bot);
    chase.digCost = 10;
    return chase;
}

/** combat.js strike(): a hit in passing takes the best weapon for that mob, except while the pathfinder digs or builds. */
export async function strikeEquip(bot, entity) {
    if (!bot.targetDigBlock && !bot.pathfinder.isBuilding()) await equipHighestAttack(bot, entity);
}

/** combat.js fight plan: the best weapon for the enemy taken on entry (defendSelf takes it again if this fails). */
export async function enter(bot, enemy) {
    try { await equipHighestAttack(bot, enemy); } catch (err) {/* defendSelf takes it again */}
}
