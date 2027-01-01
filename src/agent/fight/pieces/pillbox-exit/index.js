// (lab) pillbox v2 (Designer, 2027-01-01; tests/arena/options/pillbox-exit.json): RED comes out of his cell again.
//
// v1 (pieces/pillbox) is today's: the cell never opens, and RED leaves it only when nothing hostile is within 24 blocks.
// It keeps him alive, and then the fight stands still: in the best setups' fights with a pillbox 25-35% of the horde
// fights ran the full 300 s, RED at 20 of 20 health, mostly with 1-3 walkers left (loop-2001: 251 such fights, mean
// health 20.0, 180 of them with 1-3 left; loop-2105: 311). Most are with a hiding companion (loop-2001 horde5: 36 of 47,
// against 2 of 48 alone): the walkers go for the companion in its hole instead, and nobody sees RED through his walls (a mob
// takes a target only with a line of sight, and drops one it has not seen for 3 s), so none comes to the cell.
//
// v2 is v1 (the code below is its copy), plus:
//   leave   nothing in reach for exit_idle_s, at most exit_max walkers left, health 16+: RED takes the roof off (cobblestone
//           by hand, ~10 s, the walls still round him), puts a block under himself and steps over the wall. Under a
//           ceiling he digs through a wall instead (~20 s). A walker that comes in reach meanwhile is fought, and the
//           cell closes again.
//   out     the ordinary fight takes over for up to 45 s. It answers only what is within 8 blocks and has an easy way
//           to it, so RED goes to one further off himself, and to one it leaves alone: typically a zombie that fell
//           into the companion's hole (a replay of loop-2001 horde5|wood|hills|blocks|hiding: the last one stood in it,
//           4.8 blocks off, from 23 s to the end at 300 s). He hits it from the edge.
//           Beside a golem or the companion his blows out there go out from a jump (no sweep), as in swing-safety.
//           One close by on his own level ends the hunt: that is the ordinary fight's, which moves.
//           More than exit_max walkers within 7 blocks, or health under 10: the cell again (v1's conditions).
//   sweep   a sword blow spares a golem or the companion by the sweep's own box, not a 2.2 circle (a golem is wider).
//   stays in  while anything but zombies, husks, plain drowned and spiders is about (tridents, archers, endermen,
//           vindicators, creepers): the cell is right for those. Also with an iron golem about (a hit on it scores 0).
// With tactics.lookout.on the lookout runs v1's pillbox itself and this version has no say: try the two apart.
// With version "v1" (the default) pieces/index.js runs pieces/pillbox's own plan and nothing here is called.
import Vec3 from 'vec3';
import pf from 'mineflayer-pathfinder';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const NEIGHBOURS = [new Vec3(0, -1, 0), ...SIDES, new Vec3(0, 1, 0)];
const BLOCK_ITEMS = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|deepslate|netherrack|andesite|diorite|granite|tuff|blackstone|end_stone|sandstone|mud_bricks|bricks|stone_bricks|[a-z_]+_planks)$/;
const REACH = 3.0;   // eye to the target's box: what the server takes from a player without question
const UNSEALED_MS = 3500; // open this long: give up the cell
const QUIET_MS = 4000; // nothing hostile near for this long: the fight here is over
const OUT_HEALTH = 16;    // no way out below this
const BACK_HEALTH = 10;   // out there: below this the cell again
const OUT_MS = 45000;     // out this long, then v1's conditions decide again
const LEFT_MS = 1500;     // idle out there this long with walkers about: RED goes to the nearest himself
const HUNT_MS = 20000;    // longest one such hunt
const CROWD = 7;          // blocks: this near they count as on him
const FAR = 48;           // the arena's walkers, near or not
const EASY = new Set(['zombie', 'husk', 'zombie_villager', 'drowned', 'spider', 'cave_spider']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let logged = 0;
const note = (msg) => { if (logged++ < 80) console.log(`(lab) pillbox v2: ${msg}`); };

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

/** (v2) A sweep off e catches f: e's box grown a block sideways (half a block more for stale positions). v1's 2.2 blocks miss a golem (1.4 wide) at the corner. */
export const sweptWith = (f, e) => { const r = 1.5 + ((f.width ?? 0.6) + (e.width ?? 0.6)) / 2;
    return Math.abs(f.position.x - e.position.x) < r && Math.abs(f.position.z - e.position.z) < r && Math.abs(f.position.y - e.position.y) < 3; };

/** What to hit from inside: in reach through the wall, never with a golem or a player beside it (a sweep hits them). */
function target(bot, sparing = true) {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const box = (e) => { const w = (e.width ?? 0.6) / 2, p = e.position, h = e.height ?? 1.8;
        const c = new Vec3(Math.max(p.x - w, Math.min(eye.x, p.x + w)), Math.max(p.y, Math.min(eye.y, p.y + h)), Math.max(p.z - w, Math.min(eye.z, p.z + w)));
        return c.distanceTo(eye); };
    const friends = Object.values(bot.entities).filter(e => e !== bot.entity && (e.type === 'player' || e.name === 'iron_golem' || e.name === 'snow_golem'));
    const hp = (e) => e.metadata?.[9] ?? 20;
    const sweeps = sparing && (/sword/.test(bot.heldItem?.name ?? '') || !!skills.bestWeapon(bot, false)?.name.includes('sword'));
    return walkersNear(bot, 6).filter(e => e.name !== 'creeper' && box(e) <= REACH && !skills.justHit(bot, e)
        && !(sweeps && friends.some(f => f.position.distanceTo(e.position) < 2.2 || sweptWith(f, e))))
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

/** The walkers about that RED may come out for, nearest first; null when there are none or one of them is a reason to stay in. */
export function outFor(bot) {
    const about = walkersNear(bot, FAR);
    if (!about.length || about.some(e => !EASY.has(e.name) || isTrident(e))) return null;
    if (Object.values(bot.entities).some(e => e.name === 'iron_golem' && e.isValid !== false && e.position?.distanceTo(bot.entity.position) < FAR)) return null; // it goes for the same walkers: his blows out there hit it (two smokes of golem_horde|wood|corridor|blocks|hiding)
    const me = bot.entity.position;
    return about.sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/** The side to step out over: its wall two high with room to stand on it, toward the nearest walker. Null: none. */
export function wayOut(bot, cell, toward) {
    const roof = cell.offset(0, 2, 0);
    if (!open(bot, roof.offset(0, 1, 0))) return null;
    const d = toward.minus(cell.offset(0.5, 0, 0.5));
    return SIDES.filter(s => solid(bot, cell.plus(s).offset(0, 1, 0)) && open(bot, roof.plus(s)) && open(bot, roof.plus(s).offset(0, 1, 0)))
        .sort((a, b) => (d.x * b.x + d.z * b.z) - (d.x * a.x + d.z * a.z))[0] ?? null;
}

/** Under a ceiling: the side whose wall he can dig through, with a place to step to behind it, toward the nearest walker. Null: none. */
export function wayThrough(bot, cell, toward) {
    const d = toward.minus(cell.offset(0.5, 0, 0.5));
    return SIDES.filter(s => { const out = cell.plus(s.scaled(2)); return open(bot, out) && open(bot, out.offset(0, 1, 0)) && solid(bot, out.offset(0, -1, 0)) && solid(bot, cell.plus(s).offset(0, -1, 0)); })
        .sort((a, b) => (d.x * b.x + d.z * b.z) - (d.x * a.x + d.z * a.z))[0] ?? null;
}

/** Digs one block of the cell away. False when a walker came in reach, or a reason to stay in, before it was off. */
async function takeOff(bot, p) {
    const block = bot.blockAt(p);
    if (block?.boundingBox !== 'block') return true;
    if (!bot.canDigBlock(block)) return false;
    let over = false, off = false;
    const began = Date.now();
    const dig = bot.dig(block, true).then(() => { off = true; }, (err) => note(`dig ended after ${Date.now() - began} ms: ${err?.message}`)).finally(() => { over = true; });
    while (!over) {
        if (bot.interrupt_code || target(bot) || !outFor(bot)) bot.stopDigging();
        await sleep(50);
    }
    await dig;
    return off;
}

/** Straight away from the middle of the cell over that side, until he stands outside. */
async function stepOut(bot, cell, side, jump) {
    const mid = cell.offset(0.5, 0, 0.5), beyond = mid.plus(side.scaled(3));
    const away = () => Math.hypot(bot.entity.position.x - mid.x, bot.entity.position.z - mid.z);
    for (let i = 0; i < 60 && !bot.interrupt_code; i++) {
        const p = bot.entity.position;
        if (away() > 1.4 && bot.entity.onGround) return true;
        await bot.lookAt(new Vec3(beyond.x, p.y + 1.62, beyond.z), true);
        bot.setControlState('forward', true);
        bot.setControlState('jump', jump && p.y < cell.y + 1.9 && away() < 1); // up on the wall, then down the far side
        await bot.waitForTicks(1);
    }
    return away() > 1.4;
}

/** Roof off, a block under his feet, over the wall (or through it). True when RED stands outside. */
async function climbOut(bot, cell) {
    const near = outFor(bot)?.[0];
    if (!near) return false;
    const over = blockCount(bot) ? wayOut(bot, cell, near.position) : null, through = over ? null : wayThrough(bot, cell, near.position);
    if (!over && !through) { note(`no way out to the ${near.name}`); return false; }
    if (through) {
        const wall = cell.plus(through);
        if (!await takeOff(bot, wall.offset(0, 1, 0)) || !await takeOff(bot, wall)) return false;
        try { return await stepOut(bot, cell, through, false); } catch (err) { return false; }
        finally { bot.setControlState('forward', false); }
    }
    if (!await takeOff(bot, cell.offset(0, 2, 0))) return false;
    const item = blockItems(bot)[0];
    if (!item) return false;
    try {
        if (bot.heldItem?.type !== item.type) await bot.equip(item, 'hand');
        bot.setControlState('jump', true);
        for (let i = 0; i < 12 && !solid(bot, cell); i++) {
            await bot.waitForTicks(1);
            if (bot.entity.position.y <= cell.y + 1.02) continue;
            bot.setControlState('jump', false);
            await bot._genericPlace({ position: cell.offset(0, -1, 0) }, new Vec3(0, 1, 0), { swingArm: 'right', forceLook: true });
            break;
        }
        bot.setControlState('jump', false);
        for (let i = 0; i < 12 && !bot.entity.onGround; i++) await bot.waitForTicks(1);
        if (bot.entity.position.y < cell.y + 0.9) { note('no block under him'); return false; } // the block did not hold: the roof goes back on
        return await stepOut(bot, cell, over, true);
    } catch (err) { note(`way out: ${err.message}`); return false; } // refused: hold() goes on
    finally { for (const c of ['forward', 'jump']) bot.setControlState(c, false); }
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
        let unsealed_since = began, in_reach_at = began;
        const idle_ms = opt('tactics.pillbox.exit_idle_s') * 1000;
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
            const t = target(bot);
            if (t) in_reach_at = now;
            // (v2) nobody comes to the walls: out to them
            if (!t && sealed(bot, cell) && now - in_reach_at > idle_ms && bot.health >= OUT_HEALTH && (outFor(bot)?.length ?? 99) <= opt('tactics.pillbox.exit_max')) {
                if (await climbOut(bot, cell)) { out_until = Date.now() + OUT_MS; came_out = new Set(walkersNear(bot, FAR).map(e => e.id)); return 'out after them'; }
                in_reach_at = Date.now();
                continue;
            }
            if (walkersNear(bot, 24).length === 0 && !outFor(bot)) {
                quiet_since ||= now;
                if (now - quiet_since > QUIET_MS) return 'done';
            } else quiet_since = 0;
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

/** Where to stand to hit e: beside it or at the edge above it, the nearest such cell to RED. Null: none. */
export function standBy(bot, e) {
    const at = e.position.offset(0, 0.01, 0).floored(), me = bot.entity.position, found = [];
    for (const s of SIDES) for (let dy = -1; dy <= 2; dy++) {
        const p = at.plus(s).offset(0, dy, 0);
        if (open(bot, p) && open(bot, p.offset(0, 1, 0)) && solid(bot, p.offset(0, -1, 0))) found.push(p.offset(0.5, 0, 0.5));
    }
    return found.sort((a, b) => a.distanceTo(me) - b.distanceTo(me))[0] ?? null;
}

const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager']);
const friendBy = (bot, e) => Object.values(bot.entities).some(f => f !== bot.entity && f.position && (f.type === 'player' || FRIENDS.has(f.name)) && sweptWith(f, e));

/** One blow. With a sword and a friend beside t it goes out on the way down from a jump: a blow from the air never sweeps. */
async function swing(bot, t) {
    const w = skills.bestWeapon(bot, false);
    try {
        if (w && bot.heldItem?.type !== w.type) await bot.equip(w, 'hand');
        if (/_sword$/.test(bot.heldItem?.name ?? '') && friendBy(bot, t)) {
            bot.setControlState('jump', true);
            for (let i = 0; i < 12 && !(!bot.entity.onGround && bot.entity.velocity.y < 0 && i > 3); i++) await bot.waitForTicks(1);
            bot.setControlState('jump', false);
            if (bot.entity.onGround || target(bot, false) !== t) return; // no jump here, or it has moved off
        }
        await bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.8, 0), true);
        bot.attack(t);
        skills.noteSwing(bot, t);
    } catch (err) { /* gone */ }
    finally { bot.setControlState('jump', false); }
}

/** Walks to p while `on()` holds. False when there is no way or it took too long. */
async function walkTo(bot, p, on) {
    const moves = new pf.Movements(bot);
    moves.canDig = false;
    moves.allow1by1towers = false;
    moves.scafoldingBlocks = [];
    bot.pathfinder.setMovements(moves);
    bot.pathfinder.setGoal(new pf.goals.GoalBlock(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)));
    const until = Date.now() + 8000;
    let still_since = 0;
    try {
        while (on() && Date.now() < until) {
            if (cellOf(bot).equals(p.floored())) return true;
            if (bot.pathfinder.isMoving()) still_since = 0;
            else { still_since ||= Date.now(); if (Date.now() - still_since > 1200) return false; }
            await sleep(50);
        }
        return !on();
    } finally { bot.pathfinder.setGoal(null); bot.clearControlStates(); }
}

/** (v2) A walker close by that can get at him: not one down a hole. */
export const onHim = (bot) => walkersNear(bot, 5).some(w => w.position.y - bot.entity.position.y > -1);

/** Goes to a walker the ordinary fight leaves alone and hits it till it is dead (or others close in, or he is hurt). */
async function hunt(bot, e, crowd) {
    const until = Date.now() + HUNT_MS;
    const there = () => bot.entities[e.id] === e && e.isValid !== false;
    // one on his own level close by is the ordinary fight's, which moves: here he stands still
    const fit = () => bot.health >= BACK_HEALTH && walkersNear(bot, CROWD).length <= crowd && !onHim(bot);
    let last_swing = 0, misses = 0;
    while (!bot.interrupt_code && Date.now() < until && there()) {
        if (!fit()) return 'broke off';
        const t = target(bot, false);
        if (t) { if (Date.now() - last_swing >= cooldownOf(bot)) { await swing(bot, t); last_swing = Date.now(); } }
        else if (!skills.justHit(bot, e)) {
            const p = standBy(bot, e);
            if (!p || (cellOf(bot).equals(p.floored()) && ++misses > 20)) return 'no way to it';
            if (!cellOf(bot).equals(p.floored()) && !await walkTo(bot, p, () => !bot.interrupt_code && there() && fit() && !target(bot, false)) && ++misses > 2) return 'no way to it';
        }
        await sleep(50);
    }
    return bot.interrupt_code ? 'interrupted' : there() ? 'time' : 'dead';
}

/** (v2) Still the walkers he came out for: one of them is about, and nobody new within 16. */
export function sameFight(bot, ids) {
    return walkersNear(bot, FAR).some(e => ids.has(e.id)) && walkersNear(bot, 16).every(e => ids.has(e.id));
}

/** (v2) Out of the cell on purpose: no new one for now. Over when a crowd closes in, he is hurt, or what is about changes. */
function staysOut(bot, now, crowd) {
    if (now >= out_until) return false;
    if (outFor(bot) && walkersNear(bot, CROWD).length <= crowd && !(bot.health < BACK_HEALTH && walkersNear(bot, 16).length)) return true;
    out_until = 0;
    return false;
}

/** (v2) He came out, and the ordinary fight stands idle with walkers about: to the nearest. Null: nothing to do. */
export function leftAlone(agent, bot, now, { goes, opt }) {
    const about = outFor(bot), crowd = opt('tactics.pillbox.exit_max');
    if (!goes || !about || !agent.isIdle() || now - left_seen > 1500) left_since = now;
    left_seen = now;
    // with a golem or the companion by the nearest, not the ordinary fight's sweeps: his own blows
    const guarded = !!about && goes && now < out_until && about[0].position.distanceTo(bot.entity.position) <= 8 && friendBy(bot, about[0]) && /sword/.test(skills.bestWeapon(bot, false)?.name ?? '');
    if ((now - left_since <= LEFT_MS && !guarded) || bot.health < OUT_HEALTH || walkersNear(bot, CROWD).length > crowd) return null;
    if (skills.canShoot(bot) && skills.walkersToShoot(bot).length) return null;
    const e = about[0], far = e.position.distanceTo(bot.entity.position);
    return { owner: 'aggression', message: `Going after the ${e.name}.`, run: async () => {
        note(`hunt ${e.name} ${far.toFixed(1)} off, ${(e.position.y - bot.entity.position.y).toFixed(1)} up: ${await hunt(bot, e, crowd)}`);
        left_seen = 0;
    } };
}

let tried_at = 0, last_how = '', out_until = 0, left_since = 0, left_seen = 0;
let came_out = null; // the ids of the walkers he came out for: anyone else near is another fight, and v1's conditions hold for it
/** v1's conditions for the cell. */
function cellPlan({ bot, now, goes, defends, opt }) {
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
        console.log(`(lab) pillbox v2: ${how}`);
        tried_at = Date.now();
    } };
}

async function plan(agent, ctx) {
    const { bot, now, opt } = ctx;
    if (!opt('tactics.pillbox.on') || !bot.entity) return null;
    if (came_out && !sameFight(bot, came_out)) { came_out = null; out_until = 0; }
    if (!walkersNear(bot, FAR).length) { tried_at = 0; last_how = ''; } // a cell that would not close holds up no later fight
    const p = staysOut(bot, now, opt('tactics.pillbox.exit_max')) ? null : cellPlan(ctx);
    return p ?? (came_out && !sealed(bot, cellOf(bot)) ? leftAlone(agent, bot, now, ctx) : null);
}

export const versions = { 'tactics.pillbox': { v2: plan } };
