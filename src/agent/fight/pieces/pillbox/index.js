// (lab) pillbox (Tactician, 2026-12-22; tests/arena/options/pillbox.json). A trident drowned in range, or a pack of
// walkers closing in: RED walls himself into a sealed cell (one block wide, two high, a roof) in a single burst of
// block placements, and fights from inside it, hitting through the wall at whatever presses against it.
//
// Why it works (vanilla 1.21 rules):
//   - a drowned throws its trident only with a line of sight to its target (RangedAttackGoal), and without one it
//     walks up to him instead: it ends against the wall, in reach, unable to throw
//   - a zombie's blow needs a line of sight too (MeleeAttackGoal.canPerformAttack, 1.20.5+): through the walls none lands
//   - the server checks a player's hit for distance only (canInteractWithEntity), not sight: RED reaches what stands
//     against his walls. The plus-shaped cell leaves the diagonals open, so mobs crowd close, in reach.
// The existing digIn/doorFight builds a similar cell one block at a time, waiting on each, and then opens a window
// to fight through; this one sends every placement at once (the server takes them in order, so the upper ring
// rests on the lower one sent a moment before), checks two ticks later, re-sends what is missing, and never opens.
//
// With tactics.pillbox.on false (the default) plan() returns null at once and nothing changes.
import Vec3 from 'vec3';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const NEIGHBOURS = [new Vec3(0, -1, 0), ...SIDES, new Vec3(0, 1, 0)];
const BLOCK_ITEMS = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|deepslate|netherrack|andesite|diorite|granite|tuff|blackstone|end_stone|sandstone|mud_bricks|bricks|stone_bricks|[a-z_]+_planks)$/;
const REACH = 3.0;   // eye to the target's box: what the server takes from a player without question
const UNSEALED_MS = 3500; // open this long: give up the cell
const QUIET_MS = 4000; // nothing hostile near for this long: the fight here is over
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const solid = (bot, p) => bot.blockAt(p)?.boundingBox === 'block';
const open = (bot, p) => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'empty' && !/lava|fire/.test(b.name); };
const blockItems = (bot) => bot.inventory.items().filter(i => BLOCK_ITEMS.test(i.name));
const blockCount = (bot) => blockItems(bot).reduce((s, i) => s + i.count, 0);
const cellOf = (bot) => bot.entity.position.offset(0, 0.01, 0).floored();
const isTrident = (e) => e.name === 'drowned' && e.heldItem?.name === 'trident';

/** Hostile walkers on the ground that the cell keeps out (flyers and creepers are another matter). */
function walkersNear(bot, range) {
    const me = bot.entity.position;
    return Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false && mc.isHostile(e)
        && !skills.isFlyer(e) && Math.abs(e.position.y - me.y) < 8 && e.position.distanceTo(me) <= range);
}

/**
 * The cells to fill round `cell`, in order, each with the block it is put against: the four sides low then high,
 * the side facing the threat first, then one block on a high side and the roof against it. Null when some cell has
 * nothing to rest on.
 */
function layout(bot, cell, threats) {
    const me = bot.entity.position;
    const facing = (side) => Math.max(0, ...threats.map(e => { const d = e.position.minus(me); const l = Math.hypot(d.x, d.z) || 1;
        return (d.x * side.x + d.z * side.z) / l * (isTrident(e) ? 3 : 1) / Math.max(2, l); }));
    const sides = [...SIDES].sort((a, b) => facing(b) - facing(a));
    const wanted = [];
    for (const dy of [0, 1]) for (const s of sides) wanted.push(cell.plus(s).offset(0, dy, 0));
    const roof = cell.offset(0, 2, 0);
    if (!SIDES.some(s => solid(bot, roof.plus(s)))) wanted.push(roof.plus(sides.at(-1)));
    wanted.push(roof);
    const filled = new Set(), key = (p) => `${p.x},${p.y},${p.z}`, out = [];
    for (const p of wanted) {
        if (solid(bot, p)) { filled.add(key(p)); continue; }
        const b = bot.blockAt(p);
        if (!b || !(b.boundingBox === 'empty') || /lava/.test(b.name)) return null; // a slab, a fence, lava: not this spot
        const ref = NEIGHBOURS.map(n => p.minus(n)).find(q => (solid(bot, q) || filled.has(key(q))) && !(q.x === cell.x && q.z === cell.z && q.y >= cell.y));
        if (!ref) return null;
        out.push({ cell: p, ref, face: p.minus(ref) });
        filled.add(key(p));
    }
    return out;
}

/** True when something stands in the cell (the server refuses a block there). */
function occupied(bot, p) {
    return Object.values(bot.entities).some(e => e.isValid !== false && (e.height ?? 0) > 0.2 && !/item|arrow|orb|trident/.test(e.name ?? '')
        && Math.abs(e.position.x - p.x - 0.5) < 0.5 + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - p.z - 0.5) < 0.5 + (e.width ?? 0.6) / 2
        && e.position.y < p.y + 1 && e.position.y + (e.height ?? 1.8) > p.y);
}

/** The cell is closed on every side, two high, and over the head. */
function sealed(bot, cell) {
    return solid(bot, cell.offset(0, 2, 0)) && SIDES.every(s => solid(bot, cell.plus(s)) && solid(bot, cell.plus(s).offset(0, 1, 0)));
}

/** Sends every missing placement of the plan at once (no wait for the server between them). How many were sent. */
async function burst(bot, steps) {
    const item = blockItems(bot)[0];
    if (!item) return 0;
    if (bot.heldItem?.type !== item.type) { try { await bot.equip(item, 'hand'); } catch (err) { return 0; } }
    let sent = 0;
    for (const s of steps) {
        if (solid(bot, s.cell) || occupied(bot, s.cell)) continue;
        try { await bot._genericPlace({ position: s.ref }, s.face, { swingArm: 'right', forceLook: true }); sent++; }
        catch (err) { /* refused: the next pass */ }
    }
    return sent;
}

function cooldownOf(bot) {
    const n = bot.heldItem?.name ?? '';
    if (n.includes('sword')) return 650;
    if (n.includes('_axe')) return /wooden|stone/.test(n) ? 1270 : 1130;
    return 270;
}

/** What to hit from inside: in reach through the wall, never with a golem or a player beside it (a sweep hits them). */
function target(bot) {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const box = (e) => { const w = (e.width ?? 0.6) / 2, p = e.position, h = e.height ?? 1.8;
        const c = new Vec3(Math.max(p.x - w, Math.min(eye.x, p.x + w)), Math.max(p.y, Math.min(eye.y, p.y + h)), Math.max(p.z - w, Math.min(eye.z, p.z + w)));
        return c.distanceTo(eye); };
    const friends = Object.values(bot.entities).filter(e => e !== bot.entity && (e.type === 'player' || e.name === 'iron_golem' || e.name === 'snow_golem'));
    const hp = (e) => e.metadata?.[9] ?? 20;
    const sweeps = /sword/.test(bot.heldItem?.name ?? '') || !!skills.bestWeapon(bot, false)?.name.includes('sword');
    return walkersNear(bot, 6).filter(e => e.name !== 'creeper' && box(e) <= REACH && !skills.justHit(bot, e)
        && !(sweeps && friends.some(f => f.position.distanceTo(e.position) < 2.2)))
        .sort((a, b) => (isTrident(b) - isTrident(a)) || hp(a) - hp(b) || box(a) - box(b))[0] ?? null;
}

/** Walks to the middle of the cell, so that RED is in the way of none of his own blocks. */
async function centre(bot, cell) {
    bot.pathfinder?.setGoal?.(null);
    bot.clearControlStates();
    bot.setControlState('sneak', true);
    try {
        for (let i = 0; i < 20 && !bot.interrupt_code; i++) {
            const p = bot.entity.position;
            if (Math.hypot(cell.x + 0.5 - p.x, cell.z + 0.5 - p.z) < 0.15) break;
            await bot.lookAt(new Vec3(cell.x + 0.5, p.y + 1.62, cell.z + 0.5), true);
            bot.setControlState('forward', true);
            await sleep(50);
        }
    } finally { bot.setControlState('forward', false); bot.setControlState('sneak', false); }
    const p = bot.entity.position;
    return Math.abs(cell.x + 0.5 - p.x) < 0.19 && Math.abs(cell.z + 0.5 - p.z) < 0.19;
}

/** Builds the cell (if it is not up yet) and fights from it until nothing hostile is near. */
async function hold(bot, opt) {
    let cell = cellOf(bot);
    bot.modes?.pause?.('unstuck');
    bot.towering = true; // (modes.js self_preservation) no "I'm dying" run out of the cell
    try {
        if (!sealed(bot, cell) && !await centre(bot, cell)) return 'off-centre';
        let steps = layout(bot, cell, walkersNear(bot, 24)) ?? [];
        let last_send = 0, last_swing = 0, quiet_since = 0, last_eat = 0;
        const began = Date.now();
        let unsealed_since = began;
        while (!bot.interrupt_code && Date.now() - began < 175000) {
            const now = Date.now();
            if (!cellOf(bot).equals(cell)) return 'pushed out';
            if (sealed(bot, cell)) unsealed_since = 0;
            else {
                unsealed_since ||= now;
                // the cell will not close (a mob or the companion stands in it, the server refuses): fight as before
                if (now - unsealed_since > UNSEALED_MS) return 'could not seal';
                if (now - last_send > 150) {
                    steps = layout(bot, cell, walkersNear(bot, 24)) ?? steps;
                    if (!blockCount(bot)) return 'no blocks';
                    if (await burst(bot, steps)) last_send = Date.now(); else last_send = Date.now() - 100;
                }
            }
            if (walkersNear(bot, 24).length === 0) {
                quiet_since ||= now;
                if (now - quiet_since > QUIET_MS) return 'done';
            } else quiet_since = 0;
            const t = target(bot);
            if (t && now - last_swing >= cooldownOf(bot)) {
                const w = skills.bestWeapon(bot, false);
                if (w && bot.heldItem?.type !== w.type) { try { await bot.equip(w, 'hand'); } catch (err) { /* next */ } }
                if (now - last_swing >= cooldownOf(bot)) {
                    try {
                        await bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.8, 0), true);
                        bot.attack(t);
                        skills.noteSwing(bot, t);
                    } catch (err) { /* gone */ }
                    last_swing = Date.now();
                }
            } else if (!t && sealed(bot, cell) && now - last_eat > 3000 && skills.shouldEatToHeal(bot)) {
                await skills.eatToHeal(bot);
                last_eat = Date.now();
            }
            await sleep(50);
        }
        return 'timeout';
    } finally {
        bot.towering = false;
        bot.modes?.unpause?.('unstuck');
    }
}

let tried_at = 0, last_how = '';
export async function plan(agent, { bot, now, goes, defends, opt }) {
    if (!opt('tactics.pillbox.on')) return null;
    if (!bot.entity?.onGround || bot.entity.isInWater || bot.entity.isInLava) return null;
    const cell = cellOf(bot);
    const inside = sealed(bot, cell);
    const walkers = walkersNear(bot, 16);
    if (!walkers.length) return null;
    if (!inside) {
        if (now - tried_at < (last_how === 'could not seal' ? 8000 : 3000)) return null;
        if (skills.armourPoints(bot) > opt('tactics.pillbox.max_armour')) return null;
        const trident_range = opt('tactics.pillbox.trident_range');
        const trident = trident_range > 0 && walkersNear(bot, trident_range).some(isTrident);
        if (!trident && walkers.length < opt('tactics.pillbox.min_mobs')) return null;
        if (walkersNear(bot, 8).some(e => e.name === 'creeper')) return null; // a blast opens the cell
        if (Object.values(bot.entities).some(e => e !== bot.entity && e.type === 'player' && e.position.distanceTo(bot.entity.position) < 2.5)) return null; // the companion stands where the walls go
        if (!solid(bot, cell.offset(0, -1, 0)) || !open(bot, cell) || !open(bot, cell.offset(0, 1, 0))) return null;
        const steps = layout(bot, cell, walkers);
        if (!steps || blockCount(bot) < steps.length) return null;
    }
    tried_at = now;
    return { owner: goes ? 'aggression' : 'self_defense', message: inside ? 'Holding my pillbox.' : 'Walling myself in and fighting through the wall.', run: async () => {
        const how = last_how = await hold(bot, opt);
        console.log(`(lab) pillbox: ${how}`);
        tried_at = Date.now();
    } };
}
