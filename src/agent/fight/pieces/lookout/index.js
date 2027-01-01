// (lab) lookout (Tactician, 2027-01-01; tests/arena/options/lookout.json). The pillbox's second half: once nothing
// comes to the walls any more, RED opens his roof and hops, so that the mobs outside see him again and walk up.
//
// Why: in a replay (loop-2007, skeleton_ring|wood|open|blocks|none) RED killed 9 of 20 skeletons through the walls in
// the first 30 s, then 3 more in 270 s: the rest wandered 5-20 blocks off, he stood at 20 health and the time ran out.
// Of 260 ring fights in light gear with blocks 193 end so, with about 8 skeletons left.
//
// Why it should work (vanilla 1.21 rules):
//   - a mob forgets a target it has not seen for 60 ticks (TargetGoal), so a sealed RED is soon nobody's target
//   - a hop lifts his eyes from 1.6 to 2.9, over the two-high walls: every mob round him has a line of sight for
//     some 8 ticks, and looks for a target about every 10 (NearestAttackableTargetGoal)
//   - an archer stops to shoot only after 20 ticks of sight in a row (RangedBowAttackGoal, seeTime), a hop gives
//     fewer: it keeps walking and ends against the wall, in reach. What it does shoot is aimed at a third of his
//     height, which is behind the wall. Standing, he is as hidden as before.
// The pillbox builds and fights as it always does (its own plan and run, its own triggers); this takes over only when
// it has had nobody in reach for idle_s, and does nothing at all while tactics.pillbox.on is false.
//
// With tactics.lookout.on false (the default) plan() returns null at once and nothing changes.
import Vec3 from 'vec3';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';
import { plan as pillbox } from '../pillbox/index.js';
import { target } from '../foxhole/index.js';

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
const LID_ITEMS = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|deepslate|netherrack|andesite|diorite|granite|tuff|blackstone|end_stone|sandstone|[a-z_]+_planks)$/;
const MAX_DIG_MS = 12000;  // a cobblestone roof takes 10 s without a pickaxe; longer than this is no roof of his
const QUIET_MS = 4000;     // nothing hostile near for this long: the fight here is over
const MAX_HOLD_MS = 170000;
const SHUT_MS = 6000;      // hurt or a danger near: the roof stays on this long after it
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const solid = (bot, p) => bot.blockAt(p)?.boundingBox === 'block';
const cellOf = (bot) => bot.entity.position.offset(0, 0.01, 0).floored();
const hostiles = (bot, range) => Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false && e.position
    && mc.isHostile(e) && e.position.distanceTo(bot.entity.position) <= range);
const walkersNear = (bot, range) => hostiles(bot, range).filter(e => !skills.isFlyer(e) && Math.abs(e.position.y - bot.entity.position.y) < 8);

/** The cell's four sides stand, two high. */
export function walled(bot, cell) {
    return SIDES.every(s => solid(bot, cell.plus(s)) && solid(bot, cell.plus(s).offset(0, 1, 0)));
}

/** What an open roof lets in, or a blast at the wall: with one of these about it stays shut. */
export function danger(bot) {
    return hostiles(bot, 32).some(e => {
        const d = e.position.distanceTo(bot.entity.position);
        return skills.isFlyer(e) || (/spider/.test(e.name) && d < 10) || (e.name === 'creeper' && d < 8);
    });
}

function cooldownOf(bot) {
    const n = bot.heldItem?.name ?? '';
    if (n.includes('sword')) return 650;
    if (n.includes('_axe')) return /wooden|stone/.test(n) ? 1270 : 1130;
    return 270;
}

async function strike(bot, t) {
    const w = skills.bestWeapon(bot, false);
    try {
        if (w && bot.heldItem?.type !== w.type) await bot.equip(w, 'hand');
        await bot.lookAt(t.position.offset(0, (t.height ?? 1.8) * 0.8, 0), true);
        bot.attack(t);
        skills.noteSwing(bot, t);
    } catch (err) { /* gone */ }
}

/** Takes the roof off; stops when `stop()` says so. True when it is open. */
async function openRoof(bot, roof, stop) {
    let over = false;
    const dig = bot.dig(bot.blockAt(roof), true).catch(() => { /* stopped, or refused */ }).finally(() => { over = true; });
    while (!over) {
        if (bot.interrupt_code || stop()) { try { bot.stopDigging(); } catch (err) { /* it was done */ } break; }
        await sleep(50);
    }
    await dig;
    return !solid(bot, roof);
}

/** Puts the roof back: against a block beside it, or first one of those on top of a wall. */
async function shutRoof(bot, roof) {
    const item = bot.inventory.items().find(i => LID_ITEMS.test(i.name));
    if (!item) return;
    const put = (ref, face) => bot._genericPlace({ position: ref }, face, { swingArm: 'right', forceLook: true });
    try {
        if (bot.heldItem?.type !== item.type) await bot.equip(item, 'hand');
        let side = SIDES.find(s => solid(bot, roof.plus(s)));
        if (!side) { side = SIDES[0]; await put(roof.plus(side).offset(0, -1, 0), new Vec3(0, 1, 0)); }
        await put(roof.plus(side), side.scaled(-1)); // sent right after it: the server takes them in order
    } catch (err) { /* refused: the next pass */ }
}

/** One jump on the spot, up and down again. */
async function hop(bot) {
    bot.setControlState('jump', true);
    try { for (let i = 0; i < 5 && bot.entity.onGround; i++) await bot.waitForTicks(1); }
    finally { bot.setControlState('jump', false); }
    for (let i = 0; i < 20 && !bot.entity.onGround; i++) await bot.waitForTicks(1);
}

/** RED in his cell with nobody at the walls: roof off, hop, hit what comes, roof on when it gets dangerous. */
async function watch(bot, cell, opt) {
    const hops = opt('tactics.lookout.hops'), every_ms = opt('tactics.lookout.every_s') * 1000, min_health = opt('tactics.lookout.min_health');
    const roof = cell.offset(0, 2, 0), began = Date.now();
    let last_swing = 0, last_eat = 0, last_hop = 0, last_lid = 0, quiet_since = 0, shut_until = 0, health = bot.health, rounds = 0, struck = 0;
    bot.modes?.pause?.('unstuck');
    bot.towering = true; // (modes.js self_preservation) no "I'm dying" run out of the cell
    try {
        while (!bot.interrupt_code && Date.now() - began < MAX_HOLD_MS) {
            const now = Date.now(), me = cellOf(bot);
            if (me.x !== cell.x || me.z !== cell.z) return 'pushed out';
            if (!walled(bot, cell)) return 'a wall is down'; // the pillbox builds it up again
            if (walkersNear(bot, 24).length === 0) {
                quiet_since ||= now;
                if (now - quiet_since > QUIET_MS) return 'done';
            } else quiet_since = 0;
            if (bot.health < min_health || danger(bot) || bot.health <= health - 6) shut_until = now + SHUT_MS;
            health = bot.health > health ? bot.health : Math.max(bot.health, health - 0.05); // what he had of late: a loss of 6 within seconds shows
            const open = !solid(bot, roof), t = target(bot, !open);
            if (open && now < shut_until) { if (now - last_lid > 150) { await shutRoof(bot, roof); last_lid = Date.now(); } }
            else if (t) { if (now - last_swing >= cooldownOf(bot)) { await strike(bot, t); last_swing = Date.now(); struck++; } }
            else if (now - last_swing < 700) { /* hit a moment ago: it is still there */ }
            else if (now - last_eat > 3000 && skills.shouldEatToHeal(bot)) { await skills.eatToHeal(bot); last_eat = Date.now(); }
            else if (!open && now >= shut_until) await openRoof(bot, roof, () => !!target(bot, true) || bot.health < min_health || danger(bot));
            else if (open && now - last_hop >= every_ms) {
                rounds++;
                for (let i = 0; i < hops && !bot.interrupt_code && !target(bot, false) && bot.health >= min_health; i++) await hop(bot);
                last_hop = Date.now();
            }
            await sleep(50);
        }
        return bot.interrupt_code ? 'interrupted' : 'timeout';
    } finally {
        bot.setControlState('jump', false);
        bot.towering = false;
        bot.modes?.unpause?.('unstuck');
        console.log(`(lab) lookout: ${rounds} times up, ${struck} blows, health ${Math.round(bot.health)}`);
    }
}

/** The bot as the pillbox sees it: the same one, but `halt` ends its stand as an interrupt would. */
export function haltable(bot, halt) {
    return new Proxy(bot, {
        get: (b, k) => (k === 'interrupt_code' ? halt.now || b.interrupt_code : b[k]),
        set: (b, k, v) => { b[k] = v; return true; },
    });
}

let post = null; // the cell RED keeps watch from (its roof may be off: the pillbox no longer knows it as his)
export async function plan(agent, ctx) {
    const { bot, goes, opt } = ctx;
    if (!opt('tactics.lookout.on') || !opt('tactics.pillbox.on') || !bot.entity) return null;
    const keep = async (cell) => { post = cell; console.log(`(lab) lookout: ${await watch(bot, cell, opt)}`); };
    if (post && cellOf(bot).equals(post) && walled(bot, post) && walkersNear(bot, 24).length)
        return { owner: goes ? 'aggression' : 'self_defense', message: 'Back on the lookout.', run: () => keep(post) };
    const halt = { now: false };
    const p = await pillbox(agent, { ...ctx, bot: haltable(bot, halt) });
    if (!p) return null;
    return { ...p, run: async () => {
        let over = false, in_reach_at = Date.now();
        const stand = p.run().finally(() => { over = true; });
        while (!over) {
            await sleep(100);
            const cell = cellOf(bot), roof = bot.blockAt(cell.offset(0, 2, 0));
            if (!walled(bot, cell) || roof?.boundingBox !== 'block' || target(bot, true)) { in_reach_at = Date.now(); continue; }
            if (Date.now() - in_reach_at < opt('tactics.lookout.idle_s') * 1000 || bot.digTime(roof) > MAX_DIG_MS
                || bot.health < opt('tactics.lookout.min_health') || danger(bot) || !walkersNear(bot, 24).length) continue;
            halt.now = true;
            break;
        }
        await stand;
        if (halt.now && !bot.interrupt_code) await keep(cellOf(bot));
    } };
}
