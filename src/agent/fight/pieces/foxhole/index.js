// (lab) foxhole (Tactician, 2026-12-31; tests/arena/options/foxhole.json). The pillbox for a RED without blocks: on
// soft ground (dirt, grass: under a second a block by hand) he digs straight down two or three blocks, closes the
// hole over his head with the dirt he just dug, and hits up through the ground at whatever stands over him.
//
// Why it should work (vanilla 1.21 rules):
//   - a mob's blow needs its box, widened sideways only, to touch RED's (Mob.isWithinMeleeAttackRange): two blocks
//     down his head is 0.2 under their feet, so none reaches him, an enderman's neither
//   - zombies' blows, tridents, arrows and a creeper's fuse need a line of sight as well: the lid and the earth take it
//   - the server checks a player's hit for distance only (the pillbox fights through its walls the same way)
// Mobs that lose sight of him drift off: after lure_s with none in reach he climbs out (jump and place), is seen
// again, and the next round may dig him in again. The same climb takes him out when the fight is over.
//
// With tactics.foxhole.on false (the default) plan() returns null at once and nothing changes.
import Vec3 from 'vec3';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const LID_ITEMS = /^(dirt|coarse_dirt|rooted_dirt|cobblestone|cobbled_deepslate|stone|deepslate|netherrack|andesite|diorite|granite|tuff|blackstone|end_stone|sandstone|[a-z_]+_planks)$/;
const FALLS = /sand$|gravel|concrete_powder|anvil/;
const SOFT_MS = 1000;      // a layer that takes longer than this by hand is not soft ground
const REACH = 3.0;         // eye to the target's box: what the server takes from a player without question
const WALL_BLOCKS = 10;    // with this many blocks a wall goes up faster than a hole goes down (pillbox, wall_in, pillar)
const QUIET_MS = 4000;     // nothing hostile near for this long: the fight here is over
const LURE_HEALTH = 18;    // out to draw them in only this well: the way back down costs him, in a ring of archers most of it
const MAX_HOLD_MS = 175000;
const ARCHERS = /^(skeleton|stray|bogged|pillager|piglin|illusioner)$/;
const isArcher = (e) => ARCHERS.test(e.name) || (e.name === 'drowned' && e.heldItem?.name === 'trident');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const solid = (bot, p) => bot.blockAt(p)?.boundingBox === 'block';
const empty = (bot, p) => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'empty' && !/water|lava|fire/.test(b.name); };
const lidItems = (bot) => bot.inventory.items().filter(i => LID_ITEMS.test(i.name));
const blockCount = (bot) => lidItems(bot).reduce((s, i) => s + i.count, 0);
const cellOf = (bot) => bot.entity.position.offset(0, 0.01, 0).floored();
const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const isFriend = (bot, e) => e !== bot.entity && (e.type === 'player' || e.name === 'iron_golem' || e.name === 'snow_golem');

/** Hostile mobs on the ground (flyers are not kept busy from a hole). */
function walkersNear(bot, range) {
    const me = bot.entity.position;
    return Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false && e.position && mc.isHostile(e)
        && !skills.isFlyer(e) && Math.abs(e.position.y - me.y) < 8 && e.position.distanceTo(me) <= range);
}

function soft(bot, p) {
    const b = bot.blockAt(p);
    return !!b && b.boundingBox === 'block' && b.diggable !== false && !FALLS.test(b.name) && bot.digTime(b) <= SOFT_MS;
}

/** How deep (0-max) a hole may go down from the standing cell `top`: soft, earth on all four sides, a floor under it. */
export function depthAt(bot, top, max) {
    let d = 0;
    while (d < max) {
        const p = top.offset(0, -d - 1, 0);
        if (!soft(bot, p) || !SIDES.every(s => solid(bot, p.plus(s))) || !solid(bot, p.offset(0, -1, 0))) break;
        d++;
    }
    return d;
}

/** A straight run from RED to the cell works: one up at a time, no wall, no long drop. */
export function straightRun(bot, top) {
    const me = bot.entity.position, x1 = top.x + 0.5, z1 = top.z + 0.5, len = Math.hypot(x1 - me.x, z1 - me.z);
    let y = cellOf(bot).y;
    for (let s = 0.5; s <= len; s += 0.5) {
        const x = Math.floor(me.x + (x1 - me.x) * s / len), z = Math.floor(me.z + (z1 - me.z) * s / len);
        const dy = [1, 0, -1, -2, -3].find(d => { const c = new Vec3(x, y + d, z); return empty(bot, c) && empty(bot, c.offset(0, 1, 0)) && solid(bot, c.offset(0, -1, 0)); });
        if (dy === undefined) return false;
        y += dy;
    }
    return Math.abs(y - top.y) < 1;
}

const keyOf = (p) => `${p.x},${p.y},${p.z}`;
/** The nearest place to dig: {top, depth}, or null. Never beside a friend, nor where a mob is before RED. */
export function findSite(bot, { range, depth, threats, not = new Set() }) {
    const me = bot.entity.position, here = cellOf(bot);
    const friends = Object.values(bot.entities).filter(e => e.position && isFriend(bot, e));
    let best = null;
    const look = (dx, dz) => {
        const dist = Math.hypot(dx, dz);
        if (dist > range || (best && dist >= best.cost)) return;
        for (let dy = dist < 1 ? 0 : 3; dy >= (dist < 1 ? 0 : -3); dy--) {
            const top = here.offset(dx, dy, dz);
            if (!empty(bot, top) || !solid(bot, top.offset(0, -1, 0))) continue;
            if (!empty(bot, top.offset(0, 1, 0))) return;
            const d = depthAt(bot, top, depth);
            if (d < 2 || not.has(keyOf(top)) || (dist >= 1 && !straightRun(bot, top))) return;
            const mid = top.offset(0.5, 0, 0.5);
            if (friends.some(f => flat(f.position, mid) < 2)) return;
            if (dist > 1 && threats.some(t => flat(t.position, mid) / 3 < flat(me, mid) / 5.6)) return;
            const cost = dist + (d < depth ? 1 : 0); // a full-depth hole is worth a block's walk
            if (!best || cost < best.cost) best = { top, depth: d, cost };
            return;
        }
    };
    for (let r = 0; r <= range && !(best && r >= best.cost); r++)
        for (let i = -r; i <= r; i++) for (const [x, z] of new Set([[i, -r], [i, r], [-r, i], [r, i]])) look(x, z);
    return best;
}

function stopKeys(bot) { for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump', 'sneak']) bot.setControlState(c, false); }

/** Runs straight to the site (jumping up steps), then stands in the middle of its cell. */
async function goStand(bot, top) {
    const mid = top.offset(0.5, 0, 0.5);
    const give_up = Date.now() + 1500 + flat(bot.entity.position, mid) / 4 * 1000;
    try {
        while (!bot.interrupt_code && Date.now() < give_up) {
            const p = bot.entity.position, d = flat(p, mid);
            if (d < 0.17 && bot.entity.onGround) return Math.abs(p.y - top.y) < 0.1;
            await bot.lookAt(new Vec3(mid.x, p.y + 1.62, mid.z), true);
            bot.setControlState('sprint', d > 2);
            bot.setControlState('sneak', d < 0.5);
            bot.setControlState('forward', true);
            bot.setControlState('jump', d > 0.5 && !!bot.entity.isCollidedHorizontally);
            await bot.waitForTicks(1);
        }
        return false;
    } finally { stopKeys(bot); }
}

/** Something stands in the cell (the server refuses a block there). */
function occupied(bot, p) {
    return Object.values(bot.entities).some(e => e !== bot.entity && e.isValid !== false && e.position && (e.height ?? 0) > 0.3 && !/item|arrow|orb|trident/.test(e.name ?? '')
        && Math.abs(e.position.x - p.x - 0.5) < 0.5 + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - p.z - 0.5) < 0.5 + (e.width ?? 0.6) / 2
        && e.position.y < p.y + 1 && e.position.y + (e.height ?? 1.8) > p.y);
}

async function put(bot, ref, face) {
    const item = lidItems(bot)[0];
    if (!item) return false;
    try {
        if (bot.heldItem?.type !== item.type) await bot.equip(item, 'hand');
        await bot._genericPlace({ position: ref }, face, { swingArm: 'right', forceLook: true });
        return true;
    } catch (err) { return false; } // refused: the next pass
}

/** Closes the hole over RED's head. In a two-deep hole the lid lies on the grass, and needs a block beside it first. */
async function lid(bot, cell) {
    const top = cell.offset(0, 2, 0);
    if (solid(bot, top) || occupied(bot, top)) return;
    let side = SIDES.find(s => solid(bot, top.plus(s)));
    if (!side) {
        if (blockCount(bot) < 2) return;
        side = SIDES.find(s => solid(bot, top.plus(s).offset(0, -1, 0)) && empty(bot, top.plus(s)) && !occupied(bot, top.plus(s)));
        if (!side || !await put(bot, top.plus(side).offset(0, -1, 0), new Vec3(0, 1, 0))) return;
    }
    await put(bot, top.plus(side), side.scaled(-1)); // sent right after it: the server takes them in order
}

/** One side at his feet may be a niche (spareBlock): earth all round it, so nothing gets in there either. */
const NEXT_TO = [...SIDES, new Vec3(0, 1, 0), new Vec3(0, -1, 0)];
function closed(bot, cell) {
    return solid(bot, cell.offset(0, 2, 0)) && SIDES.every(s => solid(bot, cell.plus(s).offset(0, 1, 0))
        && (solid(bot, cell.plus(s)) || NEXT_TO.every(n => n.equals(s.scaled(-1)) || solid(bot, cell.plus(s).plus(n)))));
}

/** A block short for the lid (a dug block's drop can hop out of the hole): digs one out of the wall at his feet. */
async function spareBlock(bot, cell) {
    const s = SIDES.find(s => soft(bot, cell.plus(s)) && NEXT_TO.every(n => n.equals(s.scaled(-1)) || solid(bot, cell.plus(s).plus(n))));
    if (!s) return false;
    try { await bot.dig(bot.blockAt(cell.plus(s)), true); return true; } catch (err) { return false; }
}

function cooldownOf(bot) {
    const n = bot.heldItem?.name ?? '';
    if (n.includes('sword')) return 650;
    if (n.includes('_axe')) return /wooden|stone/.test(n) ? 1270 : 1130;
    return 270;
}

/** What to hit: in reach, the most hurt first; with a sword nothing beside a friend (the sweep); a creeper only from under the lid. */
export function target(bot, lidded) {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const box = (e) => { const w = (e.width ?? 0.6) / 2, p = e.position, h = e.height ?? 1.8;
        return new Vec3(Math.max(p.x - w, Math.min(eye.x, p.x + w)), Math.max(p.y, Math.min(eye.y, p.y + h)), Math.max(p.z - w, Math.min(eye.z, p.z + w))).distanceTo(eye); };
    const friends = Object.values(bot.entities).filter(e => e.position && isFriend(bot, e));
    const sweeps = /sword/.test(skills.bestWeapon(bot, false)?.name ?? bot.heldItem?.name ?? '');
    const hp = (e) => e.metadata?.[9] ?? 20;
    return walkersNear(bot, 6).filter(e => (lidded || e.name !== 'creeper') && box(e) <= REACH && !skills.justHit(bot, e)
        && !(sweeps && friends.some(f => f.position.distanceTo(e.position) < 2.5)))
        .sort((a, b) => hp(a) - hp(b) || box(a) - box(b))[0] ?? null;
}

async function strike(bot, t) {
    const w = skills.bestWeapon(bot, false);
    try {
        if (w && bot.heldItem?.type !== w.type) await bot.equip(w, 'hand');
        await bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.3, 0), true);
        bot.attack(t);
        skills.noteSwing(bot, t);
    } catch (err) { /* gone */ }
}

/** Digs the block under RED and drops into its place. */
async function down(bot, cell) {
    const below = cell.offset(0, -1, 0);
    try { await bot.dig(bot.blockAt(below), true); } catch (err) { return false; }
    for (let i = 0; i < 12 && bot.entity.position.y > below.y + 0.1; i++) await bot.waitForTicks(1);
    return cellOf(bot).equals(below);
}

/** Up and out: takes the lid off, then jumps and puts a block under himself until his feet are at the grass. */
async function climbOut(bot, surface) {
    for (let tries = 0; tries < 8 && !bot.interrupt_code; tries++) {
        const cell = cellOf(bot);
        if (cell.y >= surface) return true;
        const over = cell.offset(0, 2, 0);
        if (solid(bot, over)) { try { await bot.dig(bot.blockAt(over), true); } catch (err) { continue; } await sleep(600); } // its drop falls to him
        const item = lidItems(bot)[0];
        if (!item) break; // one deep a plain jump gets him out
        try { if (bot.heldItem?.type !== item.type) await bot.equip(item, 'hand'); } catch (err) { continue; }
        bot.setControlState('jump', true);
        try {
            for (let i = 0; i < 12; i++) {
                await bot.waitForTicks(1);
                if (bot.entity.position.y > cell.y + 1.02) { await put(bot, cell.offset(0, -1, 0), new Vec3(0, 1, 0)); break; }
            }
        } finally { bot.setControlState('jump', false); }
        for (let i = 0; i < 12 && !bot.entity.onGround; i++) await bot.waitForTicks(1);
    }
    return cellOf(bot).y >= surface - 1;
}

/** RED is down the hole he dug (a meal or an order took him out of hold(), not out of the ground). */
export function inHole(bot, site) {
    if (!site) return false;
    const c = cellOf(bot);
    return c.x === site.top.x && c.z === site.top.z && site.top.y - c.y >= 2 && site.top.y - c.y <= 3;
}

/** Goes to the site, digs in, lids the hole and fights from it. What ended it, for the log. */
async function hold(bot, site, opt) {
    const surface = site.top.y, lure_ms = opt('tactics.foxhole.lure_s') * 1000;
    bot.pathfinder?.setGoal?.(null);
    bot.modes?.pause?.('unstuck');
    bot.towering = true; // (modes.js self_preservation) no "I'm dying" run out of the hole
    try {
        if (!inHole(bot, site) && !await goStand(bot, site.top)) return 'could not get there';
        let cell = cellOf(bot), slips = 0;
        while (surface - cell.y < site.depth && !bot.interrupt_code) {
            if (await down(bot, cell)) { cell = cellOf(bot); continue; }
            // knocked off the spot, or something fell in with him
            if (++slips > 3) { if (surface - cellOf(bot).y < 2) return 'could not dig'; break; }
            const now_at = cellOf(bot);
            if (now_at.x !== site.top.x || now_at.z !== site.top.z) { if (!await goStand(bot, new Vec3(site.top.x, cell.y, site.top.z))) return 'knocked off'; }
            cell = cellOf(bot);
        }
        console.log(`(lab) foxhole: ${surface - cell.y} deep, ${blockCount(bot)} blocks, health ${Math.round(bot.health)}`);
        const began = Date.now();
        let last_swing = 0, last_lid = 0, last_eat = 0, in_reach_at = began, quiet_since = 0, lidded_at = 0, spares = 0;
        while (!bot.interrupt_code && Date.now() - began < MAX_HOLD_MS) {
            const now = Date.now();
            if (surface - cellOf(bot).y < 2) return 'out of the hole';
            cell = cellOf(bot);
            const lidded = closed(bot, cell);
            if (lidded && !lidded_at) { lidded_at = now; console.log(`(lab) foxhole: lid on after ${now - began} ms, health ${Math.round(bot.health)}`); }
            const t = target(bot, lidded);
            if (t) in_reach_at = now;
            if (!lidded && !t && spares < 2 && now - began > 900 * (spares + 1) && blockCount(bot) < 2 && !solid(bot, cell.offset(0, 2, 0))
                && !(blockCount(bot) && SIDES.some(s => solid(bot, cell.plus(s).offset(0, 2, 0))))) { spares++; await spareBlock(bot, cell); }
            if (!lidded && blockCount(bot) && now - last_lid > 150) { await lid(bot, cell); last_lid = Date.now(); }
            if (walkersNear(bot, 24).length === 0) {
                quiet_since ||= now;
                if (now - quiet_since > QUIET_MS) { await climbOut(bot, surface); return 'done'; }
            } else quiet_since = 0;
            if (t && now - last_swing >= cooldownOf(bot)) { await strike(bot, t); last_swing = Date.now(); }
            else if (!t && lidded && now - last_eat > 3000 && skills.shouldEatToHeal(bot)) { await skills.eatToHeal(bot); last_eat = Date.now(); }
            else if (!t && lure_ms > 0 && now - in_reach_at > lure_ms && bot.health >= LURE_HEALTH
                && (now - began > MAX_HOLD_MS - 20000 || walkersNear(bot, 24).filter(isArcher).length <= 2)) { // three archers or more shoot him dead on the way
                if (await climbOut(bot, surface)) return 'out to draw them in';
                in_reach_at = Date.now();
            }
            await sleep(50);
        }
        return bot.interrupt_code ? 'interrupted' : 'timeout';
    } finally {
        stopKeys(bot);
        bot.towering = false;
        bot.modes?.unpause?.('unstuck');
    }
}

let next_try = 0, hole = null; // the last hole dug
const failed = new Set(); // sites he could not get to or dig, until one works
export async function plan(agent, { bot, now, goes, opt }) {
    if (!opt('tactics.foxhole.on')) return null;
    if (!bot.entity?.onGround || bot.entity.isInWater || bot.entity.isInLava) return null;
    const owner = goes ? 'aggression' : 'self_defense';
    const fight = (site, message) => ({ owner, message, run: async () => {
        hole = site;
        const how = await hold(bot, site, opt);
        console.log(`(lab) foxhole: ${how}`);
        if (/^(could not|knocked)/.test(how)) failed.add(keyOf(site.top)); else failed.clear();
        if (how === 'done' || how === 'timeout') hole = null; // over: if the climb failed, the ordinary walking code digs him out
        next_try = Date.now() + (how === 'out to draw them in' ? 1500 : 3000);
    } });
    if (inHole(bot, hole)) return fight(hole, 'Back to fighting from my hole.'); // with nobody left he climbs out of it
    if (now < next_try) return null;
    const threats = walkersNear(bot, 20);
    if (threats.length < opt('tactics.foxhole.min_mobs')) return null;
    if (Object.values(bot.entities).some(e => e.name === 'iron_golem' && e.position?.distanceTo(bot.entity.position) < 16)) return null; // it holds them off, and takes the kills while RED sits in a hole
    if (blockCount(bot) >= WALL_BLOCKS || skills.armourPoints(bot) > opt('tactics.foxhole.max_armour')) return null;
    if (threats.some(e => e.name === 'creeper' && e.position.distanceTo(bot.entity.position) < 6)) return null; // it would blow over the open hole
    const site = findSite(bot, { range: opt('tactics.foxhole.walk_range'), depth: opt('tactics.foxhole.depth'), threats, not: failed });
    if (!site) { next_try = now + 2000; return null; }
    return fight(site, 'Digging in and fighting from the hole.');
}
