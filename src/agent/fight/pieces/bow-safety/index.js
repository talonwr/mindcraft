// (lab) bow-safety v2 (Designer, 2026-12-22): RED's arrows must never go into the companion (or a golem / villager).
// v1 (skills.js BOW_V1) looks only at blocks between the bow and the target (clearShot / clearArc), so an arrow was
// let go with the companion standing in the line of fire, and one hit on the companion scores the fight 0
// (board #2763: creeper_skeleton_bow, opening arrow at 1.4 s straight through the companion).
//
// v2 traces the arrow's arc (the same flight model as skills.bowAim: 0.99 drag, 0.05 gravity a tick) from the eyes,
// past the target by a few blocks (a miss flies on), and refuses the shot when it passes within `margin` blocks of a
// friend's body:
//   clear(bot, entity)        before a draw: is there a shot at this target that misses every friend?
//   release(bot, entity, ctx) the moment of letting go, along where the bot really looks: clear -> let go (true);
//                             not clear -> keep the bow drawn and re-aim while ctx.hold allows ('hold', or waiting
//                             up to hold_ms when ctx.reaim is given), else cancel the draw without an arrow (false).
// A draw is cancelled by switching the hotbar slot and back: the server stops using the item without releasing it.
import { opt } from '../index.js';

const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager']);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const margin = () => Number(opt('tactics.bow_safety.margin') ?? 1.0);
const holdMs = () => Number(opt('tactics.bow_safety.hold_ms') ?? 1500);
let logged = 0;
const note = (msg) => { if (logged++ < 40) console.log(`(lab) bow-safety: ${msg}`); };

function friends(bot) {
    return Object.values(bot.entities).filter(e => e && e !== bot.entity && e.isValid !== false && e.position
        && (e.type === 'player' || FRIENDS.has(e.name)));
}

function aimPoint(entity) { return entity.position.offset(0, (entity.height ?? 1.8) * 0.65, 0); }

/** The look that lands a fully drawn (or `speed`) arrow on the point: skills.bowAim's search, kept local. */
function aimAt(bot, point, speed = 3) {
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const dx = point.x - eye.x, dz = point.z - eye.z, dy = point.y - eye.y;
    const dist = Math.hypot(dx, dz);
    const yaw = Math.atan2(-dx, -dz);
    const up = Math.atan2(dy, dist) * 180 / Math.PI;
    const [low, high, by] = up > 40 ? [Math.floor(up), 89, 0.1] : [-80, 45, 0.25];
    let best = null;
    for (let deg = low; deg <= high; deg += by) {
        const pitch = deg * Math.PI / 180;
        let vx = speed * Math.cos(pitch), vy = speed * Math.sin(pitch), x = 0, y = 0, px = 0, py = 0, t = 0;
        while (x < dist && t < 100) { px = x; py = y; x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05; t++; }
        if (x < dist) continue;
        const f = x === px ? 0 : (dist - px) / (x - px);
        const miss = Math.abs(py + (y - py) * f - dy);
        if (!best || miss < best.miss) best = { yaw, pitch, miss };
    }
    return best && best.miss < 0.75 ? best : null;
}

/**
 * The first friend the arrow fired at (yaw, pitch, speed) passes within the margin of, before it is `reach`
 * horizontal blocks out, or null. A friend's box is 0.6 wide and its height tall, grown by the margin.
 */
function friendOnArc(bot, yaw, pitch, speed, reach) {
    const fs = friends(bot);
    if (!fs.length) return null;
    const m = margin();
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const near = fs.filter(f => Math.hypot(f.position.x - eye.x, f.position.z - eye.z) <= reach + 2);
    if (!near.length) return null;
    let vx = -Math.sin(yaw) * Math.cos(pitch) * speed, vy = Math.sin(pitch) * speed, vz = -Math.cos(yaw) * Math.cos(pitch) * speed;
    let x = eye.x, y = eye.y, z = eye.z;
    for (let t = 0; t < 100; t++) {
        for (let s = 1; s <= 6; s++) {
            const px = x + vx * s / 6, py = y + vy * s / 6, pz = z + vz * s / 6;
            const out = Math.hypot(px - eye.x, pz - eye.z);
            if (out > reach) return null;
            // the margin is for the friend moving while the arrow flies: next to the bow there is no time to move
            const mm = Math.min(m, 0.25 + out * 0.12);
            for (const f of near) {
                const half = (f.width ?? 0.6) / 2 + mm, h = f.height ?? 1.8;
                if (Math.abs(px - f.position.x) <= half && Math.abs(pz - f.position.z) <= half
                    && py >= f.position.y - mm && py <= f.position.y + h + mm) return f;
            }
            if (py < eye.y - 40) return null;
        }
        x += vx; y += vy; z += vz;
        vx *= 0.99; vy = vy * 0.99 - 0.05; vz *= 0.99;
    }
    return null;
}

/** How far past the target a missed arrow is watched: a few blocks, the arrow drops out soon after a miss. */
const PAST = 4;
function reachFor(bot, entity) {
    const e = bot.entity.position;
    return Math.hypot(entity.position.x - e.x, entity.position.z - e.z) + PAST;
}

/** v2 clear: a fully drawn shot at the target's body (or head) passes no friend. */
function clear(bot, entity) {
    if (!entity?.position) return true;
    const reach = reachFor(bot, entity);
    for (const point of [aimPoint(entity), entity.position.offset(0, (entity.height ?? 1.8) * 0.9, 0)]) {
        const aim = aimAt(bot, point);
        if (!aim) {
            // no arc found (too far / steep): judge the straight line, the arc's lower bound at short range
            const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
            const d = point.minus(eye), hd = Math.hypot(d.x, d.z);
            if (!friendOnArc(bot, Math.atan2(-d.x, -d.z), Math.atan2(d.y, hd), 3, reach)) return true;
            continue;
        }
        if (!friendOnArc(bot, aim.yaw, aim.pitch, 3, reach)) return true;
    }
    note(`no shot at ${entity.name}: a friend is in the line of fire`);
    return false;
}

function speedFor(held) {
    const t = Math.max(0, held - 50) / 1000;
    return Math.max(0.3, 3 * Math.min(1, (t * t + 2 * t) / 3));
}

/** Along where the bot looks now, with the bow drawn `held` ms: no friend in the way. */
function lookClear(bot, entity, held) {
    const reach = entity?.position ? reachFor(bot, entity) : 40;
    return !friendOnArc(bot, bot.entity.yaw, bot.entity.pitch, speedFor(held), reach);
}

/** Puts a drawn bow down without an arrow: the server stops using an item when the held slot changes (and the
 * release packet after that does nothing). Synchronous, so callers that equip something next are not undone. */
function cancelDraw(bot) {
    const slot = bot.quickBarSlot ?? 0;
    try {
        bot.setQuickBarSlot((slot + 1) % 9);
        bot.deactivateItem(); // the wrappers' state (reflexes, timeline)
    } finally {
        try { bot.setQuickBarSlot(slot); } catch (err) { /* gone */ }
    }
}

/** v2 drop: a draw ended early (the duel stopping, the shield going up): let go only when no friend is in the line. */
function drop(bot, entity) {
    bot._bow_target = { entity, at: Date.now() };
    if (lookClear(bot, entity, 1100)) return bot.deactivateItem();
    note('draw put down without an arrow: a friend in the line');
    cancelDraw(bot);
}

/**
 * v2 release. ctx: { held (ms drawn), hold (true: may keep the bow drawn, returns 'hold' when blocked),
 * reaim (async fn: waits here up to hold_ms, re-aiming, until the line clears) }.
 */
async function release(bot, entity, ctx = {}) {
    bot._bow_target = { entity, at: Date.now() };
    const began = Date.now(), held0 = ctx.held ?? 1100;
    while (true) {
        const held = held0 + (Date.now() - began);
        if (lookClear(bot, entity, held)) { bot.deactivateItem(); return true; }
        if (ctx.hold) return 'hold';
        if (!ctx.reaim || Date.now() - began >= holdMs() || bot.interrupt_code) break;
        await ctx.reaim();
        await sleep(50);
    }
    note(`held fire${entity?.name ? ` at ${entity.name}` : ''}: a friend in the line, draw cancelled`);
    cancelDraw(bot);
    await sleep(50);
    return false;
}

/**
 * The last guard, under every caller: with v2, a drawn bow is let go (bot.deactivateItem) only when no friend is on
 * the arc along where the bot looks; else the draw is put down without an arrow. This covers the releases no
 * caller checks (a duel or a shot cut short by an interrupt, a reflex lowering what is held).
 */
export function install(bot) {
    if (opt('tactics.bow_safety.version') !== 'v2') return;
    const act = bot.activateItem, deact = bot.deactivateItem;
    let drawn_at = 0;
    bot.activateItem = function (offHand = false, ...a) {
        if (!offHand) drawn_at = bot.heldItem?.name === 'bow' ? Date.now() : 0;
        return act.call(this, offHand, ...a);
    };
    bot.deactivateItem = function (...a) {
        const held = drawn_at ? Date.now() - drawn_at : 0;
        drawn_at = 0;
        if (held && bot.heldItem?.name === 'bow' && !lookClear(bot, Date.now() - (bot._bow_target?.at ?? 0) < 3000 ? bot._bow_target.entity : null, held)) {
            note('a release with a friend in the line put down without an arrow');
            const slot = bot.quickBarSlot ?? 0;
            try { bot.setQuickBarSlot((slot + 1) % 9); return deact.apply(this, a); }
            finally { try { bot.setQuickBarSlot(slot); } catch (err) { /* gone */ } }
        }
        return deact.apply(this, a);
    };
}

export const versions = {
    'tactics.bow_safety': {
        v2: { clear, release, drop },
    },
};
// for a unit check without a bot server
export const _test = { friendOnArc, clear, lookClear, aimAt };
