// (lab) reaper (Tactician, 2026-12-25; tests/arena/options/reaper.json). A ring of archers: RED still runs to the
// corner and turns his shield to them (skills.shieldCorner's run), but he no longer just stands there. The archers
// shoot into each other's backs and wear each other down; RED steps out to finish the weakened ones in reach and comes
// back, and when only a few are left he goes and kills them instead of waiting behind the shield.
//
// Why it should work (vanilla 1.21, Paper 1.21.11, hard):
//   - a skeleton hit by another's arrow turns on it (HurtByTargetGoal): in the corner, with the whole ring on one side,
//     most arrows that miss RED hit a skeleton. In a replay (reference, skeleton_ring|iron|open|noblocks|none) 15 of 20
//     skeletons died that way, but RED's kills (the scorer's totalKillCount, half the north star) were 2: a mob killed by
//     a mob is nobody's kill. Weakened skeletons (0-7 hp) stood 4-10 blocks from him the whole fight.
//   - a mob's health is sent to the client (metadata 9): RED sees which are one blow from dead, and that blow is his kill.
//     Any mob he hit in the last 5 s that dies to an arrow is credited to him too (lastHurtByPlayer, 100 ticks).
//   - in the same replay the last 3 skeletons (1-5 hp each, 7-12 blocks off) shot RED from 7.8 hp to dead over 15 s
//     while he held the shield in the corner (shieldCorner stands until fewer than 3 see him). One blow each ends it.
// skeleton_ring is the lab's worst scenario (archers group, reference 0.20; noblocks 0.10-0.18, 1.6 kills of 20).
//
// With tactics.reaper.on false (the default) plan() returns null at once and nothing changes.
import Vec3 from 'vec3';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';
import { pick } from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const REACH = 3.0;           // eye to the target's box: what the server takes without question
const TAG_MS = 4500;         // a mob RED hit this recently dies as his kill (lastHurtByPlayer lasts 100 ticks)
const SORTIE_MS = 3500;      // longest a step out lasts before RED turns back
const HOME_MS = 3500;        // longest the way back to the corner lasts
const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager', 'wandering_trader']);
const WEAPON_DAMAGE = { wooden: 4, golden: 4, stone: 5, iron: 6, diamond: 7, netherite: 8 };

let logged = 0;
const note = (msg) => { if (logged++ < 60) console.log(`(lab) reaper: ${msg}`); };

const hpOf = (e) => (typeof e?.metadata?.[9] === 'number' ? e.metadata[9] : 20);
const alive = (bot, e) => !!e && bot.entities[e.id] === e && e.isValid !== false && hpOf(e) > 0;
const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const ranged = (e) => pick('tactics.drowned_trident', skills.RANGED_V1)(e);
const foe = (e) => pick('tactics.neutral_restraint', skills.FOE_V1).foe(e);

function shieldInOffhand(bot) {
    try { return !!bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')]?.name?.includes('shield'); } catch (err) { return false; }
}
function blockCount(bot) {
    return bot.inventory.items().filter(i => /^(cobblestone|cobbled_deepslate|dirt|stone|netherrack|[a-z_]+_planks)$/.test(i.name)).reduce((s, i) => s + i.count, 0);
}
function cooldownOf(bot) {
    const n = bot.heldItem?.name ?? '';
    if (n.includes('sword')) return 650;
    if (n.includes('_axe')) return /wooden|stone/.test(n) ? 1270 : 1130;
    return 270;
}
/** One blow from the best weapon (no crit, no enchantment): what a mob must be down to for one blow to kill it. */
function blowDamage(bot) {
    const w = skills.bestWeapon(bot, false);
    const n = w?.name ?? '';
    const base = WEAPON_DAMAGE[n.split('_')[0]];
    if (n.endsWith('_sword')) return base ?? 4;
    if (n.endsWith('_axe')) return (base ?? 4) + 3;
    return 1;
}

/** Hostile walkers on the ground (what the reaper may strike), and the friends a blow must never touch. */
function foes(bot, range) {
    const me = bot.entity.position;
    return Object.values(bot.entities).filter(e => e !== bot.entity && e.position && e.type !== 'player' && !FRIENDS.has(e.name)
        && alive(bot, e) && mc.isHostile(e) && foe(e) && !skills.isFlyer(e) && Math.abs(e.position.y - me.y) < 6 && e.position.distanceTo(me) <= range);
}
const friends = (bot) => Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && e.isValid !== false && (e.type === 'player' || FRIENDS.has(e.name)));
/** A blow at e can't touch a friend: none within the sweep's reach of it. */
const clearOfFriends = (bot, e) => !friends(bot).some(f => f.position.distanceTo(e.position) < 2.6);

function boxDist(bot, e) {
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const w = (e.width ?? 0.6) / 2, p = e.position, h = e.height ?? 1.8;
    const c = new Vec3(Math.max(p.x - w, Math.min(eye.x, p.x + w)), Math.max(p.y, Math.min(eye.y, p.y + h)), Math.max(p.z - w, Math.min(eye.z, p.z + w)));
    return c.distanceTo(eye);
}

/** The same ring test as skills.archersAround, with the reaper's own say on shields and blocks. */
function ringAround(bot, opt) {
    if (skills.archersAround(bot)) return true;
    if (!opt('tactics.corner_run.on')) return false;
    if (!shieldInOffhand(bot) && !opt('tactics.reaper.no_shield')) return false;
    if (opt('tactics.wall_in.on') && blockCount(bot) >= opt('tactics.wall_in.min_blocks') && !opt('tactics.reaper.with_blocks')) return false;
    const seeing = skills.archersSeeing(bot, 24);
    if (seeing.length < opt('tactics.corner_run.min_archers')) return false;
    const me = bot.entity.position;
    const angles = seeing.map(e => Math.atan2(e.position.x - me.x, e.position.z - me.z)).sort((a, b) => a - b);
    let widest = 0;
    for (let i = 0; i < angles.length; i++) widest = Math.max(widest, (i + 1 < angles.length ? angles[i + 1] : angles[0] + 2 * Math.PI) - angles[i]);
    return widest < Math.PI * 4 / 3;
}

/** The archers still standing anywhere near (in sight or not). */
const archersLeft = (bot) => foes(bot, 40).filter(ranged);

async function equipWeapon(bot) {
    const w = skills.bestWeapon(bot, false);
    if (w && bot.heldItem?.type !== w.type) { try { await bot.equip(w, 'hand'); } catch (err) { /* next time */ } }
}

/** One blow at e if it is in reach and the weapon is ready. True when the blow was thrown. */
async function strike(bot, e, state) {
    if (!alive(bot, e) || boxDist(bot, e) > REACH || skills.justHit(bot, e) || !clearOfFriends(bot, e)) return false;
    await equipWeapon(bot);
    if (Date.now() - state.last_swing < cooldownOf(bot)) return false;
    try {
        bot.deactivateItem();
        await bot.lookAt(e.position.offset(0, (e.height ?? 1.8) * 0.8, 0), true);
        bot.attack(e);
        skills.noteSwing(bot, e);
        state.tagged.set(e.id, Date.now());
    } catch (err) { return false; }
    state.last_swing = Date.now();
    return true;
}

/** Runs straight at a point (sprinting, jumping what it bumps into) until `done()` or the time is up or no way on. */
async function runTo(bot, where, ms, done) {
    const began = Date.now();
    let last = bot.entity.position.clone(), still_since = 0;
    try {
        bot.deactivateItem();
        while (Date.now() - began < ms && !bot.interrupt_code) {
            const w = typeof where === 'function' ? where() : where;
            if (!w) return 'gone';
            if (await done()) return 'there';
            const me = bot.entity.position;
            await bot.look(Math.atan2(-(w.x - me.x), -(w.z - me.z)), 0, true);
            bot.setControlState('forward', true);
            bot.setControlState('sprint', true);
            bot.setControlState('jump', !!bot.entity.isCollidedHorizontally);
            await sleep(50);
            const moved = bot.entity.position.distanceTo(last);
            last = bot.entity.position.clone();
            if (moved < 0.03) { still_since ||= Date.now(); if (Date.now() - still_since > 700) return 'stuck'; }
            else still_since = 0;
        }
        return bot.interrupt_code ? 'interrupted' : 'time';
    } finally { bot.clearControlStates(); }
}

/** The weakened foe worth a step out for: one blow from dead (or tagged-worthy), in range, nearest first. */
function prey(bot, opt, home) {
    const one = blowDamage(bot) * opt('tactics.reaper.finish_blows');
    const range = opt('tactics.reaper.sortie_range');
    const me = bot.entity.position;
    return foes(bot, range + 1).filter(e => e.name !== 'creeper' && hpOf(e) <= one && flat(e.position, home) <= range && clearOfFriends(bot, e))
        .sort((a, b) => (hpOf(a) - hpOf(b)) * 0.3 + e_dist(a, me) - e_dist(b, me))[0] ?? null;
}
const e_dist = (e, me) => e.position.distanceTo(me);

/** Goes for one foe: run at it, strike when in reach, until it is dead or the time is up. */
async function goFor(bot, e, state, ms) {
    const how = await runTo(bot, () => (alive(bot, e) ? e.position : null), ms, async () => {
        if (!alive(bot, e)) return true;
        if (boxDist(bot, e) <= REACH) {
            bot.setControlState('forward', false);
            bot.setControlState('sprint', false);
            const struck = await strike(bot, e, state);
            return !alive(bot, e) || (struck && state.one_blow);
        }
        return false;
    });
    return alive(bot, e) ? how : 'killed';
}

/** The stand in the corner: shield to the ring, hit what is in reach, step out for the weakened, hunt the last few. */
async function reap(bot, opt) {
    const began = Date.now();
    const state = { last_swing: 0, tagged: new Map(), one_blow: true };
    const home = bot.entity.position.clone();
    const huntBelow = opt('tactics.reaper.hunt_below');
    const minHealth = opt('tactics.reaper.min_health');
    let last_eat = 0, sorties = 0, kills_seen = 0;
    bot.in_duel = true; // the shield reflex leaves the shield and the facing to this
    bot.modes?.pause?.('unstuck');
    try {
        while (Date.now() - began < 170000) {
            if (bot.interrupt_code) return 'interrupted';
            const left = archersLeft(bot);
            const near = foes(bot, 24);
            if (!near.length && !left.length) return 'done';
            // the last few: go and kill them, the weakest near first
            const me = bot.entity.position;
            const t = left.length && left.length <= huntBelow
                ? left.filter(e => clearOfFriends(bot, e)).sort((a, b) => (e_dist(a, me) + hpOf(a) * 0.25) - (e_dist(b, me) + hpOf(b) * 0.25))[0] : null;
            if (t) {
                state.one_blow = false;
                const how = await goFor(bot, t, state, 6000);
                note(`hunt ${t.name}#${t.id} hp ${hpOf(t).toFixed(0)}: ${how} (${left.length} left)`);
                if (how === 'stuck') await sleep(150);
                continue;
            }
            // something in reach: hit it (a tag makes its death by an arrow RED's kill)
            const inReach = near.filter(e => e.name !== 'creeper' && boxDist(bot, e) <= REACH).sort((a, b) => hpOf(a) - hpOf(b))[0];
            if (inReach && await strike(bot, inReach, state)) { await sleep(50); continue; }
            // a weakened one within a few steps: out, one blow, back
            const p = bot.health >= minHealth ? prey(bot, opt, home) : null;
            if (p && !inReach) {
                sorties++;
                state.one_blow = true;
                const hp0 = hpOf(p);
                const how = await goFor(bot, p, state, SORTIE_MS);
                if (how === 'killed') kills_seen++;
                note(`sortie ${sorties} at ${p.name}#${p.id} hp ${hp0.toFixed(0)} ${flat(p.position, home).toFixed(1)} out: ${how}`);
                await runTo(bot, home, HOME_MS, async () => flat(bot.entity.position, home) < 0.8);
                continue;
            }
            // fewer than three see RED and none is weak in reach: the corner's job is done (as skills.shieldCorner)
            const seeing = skills.archersSeeing(bot, 32);
            if (seeing.length < 3) return 'done';
            // nothing to do: shield up, turned to the middle of those that see RED; eat when hurt and nothing is near
            const now = Date.now();
            if (!foes(bot, 5).length && now - last_eat > 4000 && skills.shouldEatToHeal(bot)) {
                bot.deactivateItem();
                await skills.eatToHeal(bot);
                await equipWeapon(bot);
                last_eat = Date.now();
                continue;
            }
            if (seeing.length) {
                let x = 0, y = 0, z = 0;
                for (const e of seeing) { x += e.position.x; y += e.position.y + 1.5; z += e.position.z; }
                try { await bot.lookAt(new Vec3(x / seeing.length, y / seeing.length, z / seeing.length), true); } catch (err) { /* next tick */ }
            }
            if (shieldInOffhand(bot) && !bot.usingHeldItem) bot.activateItem(true);
            await sleep(50);
        }
        return 'timeout';
    } finally {
        bot.clearControlStates();
        try { bot.deactivateItem(); } catch (err) { /* nothing held */ }
        bot.in_duel = false;
        bot.modes?.unpause?.('unstuck');
        note(`stand over: ${sorties} sorties, ${kills_seen} finished`);
    }
}

let tried_at = 0;
const ring_ids = new Set(); // the archers of the ring RED answered (entity ids are unique on a server): only they are hunted
export async function plan(agent, { bot, now, goes, opt }) {
    if (!opt('tactics.reaper.on')) return null;
    if (!goes || !bot.entity || bot.entity.isInLava) return null;
    if (now - tried_at < 1000) return null;
    const left = archersLeft(bot);
    if (!left.length) return null;
    const hunting = left.length <= opt('tactics.reaper.hunt_below') && left.some(e => ring_ids.has(e.id)); // the ring was answered already: its last few are hunted
    if (!hunting && !ringAround(bot, opt)) return null;
    if (!hunting) for (const e of left) ring_ids.add(e.id);
    tried_at = now;
    return { owner: 'aggression', message: hunting ? 'Only a few archers left. Going after them.' : 'Archers all round! To a corner, and I pick off the weak ones.', run: async () => {
        if (!hunting) {
            const how = await skills.shieldCorner(bot, 0); // the run to the corner only (its stand is replaced by reap)
            if (how === 'interrupted') { tried_at = Date.now(); return; }
        }
        const how = await reap(bot, opt);
        note(`reap: ${how}`);
        tried_at = Date.now();
    } };
}
