// (lab) kite (Tactician, 2026-12-24; tests/arena/options/kite.json). Against trident drowned, or a big pack of walkers,
// with a bow and arrows and no blocks to hide behind: RED never stands still. He runs (sprints) along the line that
// keeps him farthest from every walker and out of the corners, across the line of the trident drowned, and draws
// the bow while still walking that way (mineflayer walks at full walking speed with the bow up) whenever nothing
// reaches him before the draw is done. In reach of a walker with no gap, he hits it in passing and runs on.
//
// Why it works (vanilla 1.21 rules):
//   - a drowned throws its trident every 40 ticks (RangedAttackGoal, min = max interval 40) at the spot where the
//     target is at the throw, with no lead; the trident flies at 1.6 blocks a tick. Anything moving across its line at
//     walking speed is a block aside after ~4 ticks: from 5 blocks out every throw misses a target on the move. Two
//     hits killed an unarmoured RED standing to shoot or swing (board 3103: drowned_land_bow 0.04, dead in 2-5 s).
//   - the throws can be seen: a trident entity appears beside the drowned. After one, that drowned does not throw
//     for 2 s; that is the window for a draw (a 0.6 s draw already does 4 damage, a full 1 s one 6+).
//   - a zombie walks at ~2.3 blocks a second (speed 0.23), a baby at ~5.2, a sprinting player at 5.6 (7 with jumps):
//     the adults are left behind, the babies come out ahead of the pack one at a time and are shot or hit alone
//     instead of 20 at once (horde20_bow 0.01: 11-13 zombie hits in ~5 s standing among them).
//
// With tactics.kite.on false (the default) plan() returns null at once and nothing changes.
import Vec3 from 'vec3';
import * as mc from '../../../../utils/mcdata.js';
import * as skills from '../../../library/skills.js';
import { pick } from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const BOW_V1 = { clear: () => true, release: (bot) => { bot.deactivateItem(); return true; }, drop: (bot) => bot.deactivateItem() }; // as skills.js BOW_V1
const THROW_MS = 2000;      // a drowned's throw interval (40 ticks)
const FULL_DRAW = 1100;     // a full draw and a tick over
const QUIET_MS = 3000;      // nothing hostile in range this long: the fight here is over
const RANGE = 40;           // walkers this close are watched
const SPRINT = 5.6;         // blocks a second
const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager']);
const DIRS = Array.from({ length: 16 }, (_, i) => i * Math.PI / 8);

let logged = 0;
const note = (msg) => { if (logged++ < 60) console.log(`(lab) kite: ${msg}`); };

const isThrower = (e) => e?.name === 'drowned' && e.heldItem?.name === 'trident';
const hasBow = (bot) => { const items = bot.inventory.items(); return items.some(i => i.name === 'bow') && items.some(i => i.name.includes('arrow')); };
const alive = (bot, e) => !!e && bot.entities[e.id] === e && e.isValid !== false && !(typeof e.metadata?.[9] === 'number' && e.metadata[9] <= 0);
const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

/** Hostile walkers on the ground near (flyers are shot by the core code). */
function walkers(bot, range = RANGE) {
    const me = bot.entity.position;
    return Object.values(bot.entities).filter(e => e !== bot.entity && e.position && alive(bot, e) && mc.isHostile(e) && e.type !== 'player'
        && !FRIENDS.has(e.name) && !skills.isFlyer(e) && Math.abs(e.position.y - me.y) < 8 && e.position.distanceTo(me) <= range);
}
const friends = (bot) => Object.values(bot.entities).filter(e => e && e !== bot.entity && e.position && e.isValid !== false && (e.type === 'player' || FRIENDS.has(e.name)));

// ---- what each walker is doing: speed, and when each drowned last threw --------------------------------------------
const tracks = new Map();   // id -> [{t, p}]
const thrown = new Map();   // drowned id -> when it last threw
const first_seen = new Map(); // drowned id -> when it was first seen holding a trident
const fast = new Set();     // ids seen moving faster than an adult zombie (babies)

function track(bot, list, now) {
    for (const e of list) {
        const l = tracks.get(e.id) ?? [];
        l.push({ t: now, p: e.position.clone() });
        while (l.length > 2 && now - l[0].t > 500) l.shift();
        tracks.set(e.id, l);
        if (l.length >= 2 && now - l[0].t >= 250 && flat(l.at(-1).p, l[0].p) / ((now - l[0].t) / 1000) > 3.6) fast.add(e.id);
        if (isThrower(e) && !first_seen.has(e.id)) first_seen.set(e.id, now);
    }
}
/** Blocks a tick it moved lately (horizontal). */
function velocity(e, now) {
    const l = tracks.get(e.id);
    if (!l || l.length < 2 || l.at(-1).t - l[0].t < 100) return new Vec3(0, 0, 0);
    const v = l.at(-1).p.minus(l[0].p).scaled(50 / (l.at(-1).t - l[0].t));
    v.y = 0;
    return v;
}
const isBaby = (e) => fast.has(e.id) || (/zombie|drowned|husk/.test(e.name) && e.metadata?.[16] === true);
/** How fast it may come at RED, blocks a second. */
const speedOf = (e) => isBaby(e) ? 5.3 : /spider|vindicator|piglin|hoglin|ravager/.test(e.name) ? 4.2 : 2.5;

/** A straight line between two points with no solid block on it. */
function lineClear(bot, a, b) {
    const d = b.minus(a), len = d.norm(), steps = Math.ceil(len / 0.4);
    for (let i = 1; i < steps; i++) { const bl = bot.blockAt(a.plus(d.scaled(i / steps))); if (bl && bl.boundingBox === 'block') return false; }
    return true;
}
const eyeOf = (e) => e.position.offset(0, (e.height ?? 1.8) * 0.85, 0);
const myEye = (bot) => bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);

/** The trident drowned within 48 blocks that have RED in sight. */
const throwersInSight = (bot) => walkers(bot, 48).filter(e => isThrower(e) && lineClear(bot, eyeOf(e), myEye(bot)));

/**
 * Ms until the next throw RED must not be standing still for (Infinity when no drowned that sees him is due). strict
 * (more throwers in sight than max_throwers): a drowned whose last throw was not seen counts as about to throw.
 */
function throwWindow(bot, now, seeing = throwersInSight(bot), strict = false) {
    let w = Infinity;
    for (const e of seeing) {
        const last = thrown.get(e.id);
        let next;
        if (last !== undefined && now <= last + THROW_MS + 300) next = last + THROW_MS;
        else if (strict) next = now;
        else if (last !== undefined) next = now - last > THROW_MS * 2 + 600 ? Infinity : now; // a throw missed: due any moment; long quiet: it is after someone else
        else {
            const f = first_seen.get(e.id) ?? now; // the first throw comes ~41 ticks after it takes RED for its target
            next = now - f > THROW_MS * 2 + 600 ? Infinity : Math.max(now, f + THROW_MS - 400);
        }
        w = Math.min(w, next - now);
    }
    return w;
}

// ---- the ground: where RED can run -------------------------------------------------------------------------------
const passable = (b) => !!b && b.boundingBox === 'empty' && !/water|lava|fire|cobweb|sweet_berry|powder_snow/.test(b.name);
const ground = (b) => !!b && b.boundingBox === 'block' && !/magma|cactus|campfire/.test(b.name);

/** The standing height at column (x, z) near level y (a step up of one, or down of two), or null. */
function standAt(bot, x, y, z) {
    for (const dy of [0, 1, -1, -2]) {
        const f = new Vec3(Math.floor(x), y + dy, Math.floor(z));
        if (passable(bot.blockAt(f)) && passable(bot.blockAt(f.offset(0, 1, 0))) && ground(bot.blockAt(f.offset(0, -1, 0)))) {
            if (dy === 1 && !passable(bot.blockAt(new Vec3(Math.floor(x), y + 2, Math.floor(z))))) continue; // no room to jump up
            return y + dy;
        }
    }
    return null;
}
/** How far (blocks) RED can run from `from` toward dir before a wall, water or a drop, up to max. */
function runLength(bot, from, dx, dz, max = 6) {
    let y = Math.floor(from.y + 0.01), d = 0;
    for (let s = 0.7; s <= max; s += 0.7) {
        const ny = standAt(bot, from.x + dx * s, y, from.z + dz * s);
        if (ny === null) break;
        y = ny; d = s;
    }
    return d;
}

let heading = null; // the last chosen run direction (yaw)
const state = { mode: 'off', turned: 0 }; // for the debug lines: off, run, draw, idle

/** The best direction to run (yaw), or null when there is nowhere to go. */
function chooseRun(bot, threats, now, k) {
    const me = bot.entity.position;
    const throwers = threats.filter(isThrower);
    const imminent = k.window < 700 || k.seeing > k.max_throwers;
    let best = null;
    for (const yaw of DIRS) {
        const dx = -Math.sin(yaw), dz = -Math.cos(yaw);
        const reach = runLength(bot, me, dx, dz, 6);
        if (reach < 1.4) continue;
        let worst = 6;
        for (const t of [0.25, 0.5, 0.8, 1.2]) {
            const run = Math.min(SPRINT * t, reach);
            const p = new Vec3(me.x + dx * run, me.y, me.z + dz * run);
            for (const m of threats) {
                const to = p.minus(m.position); to.y = 0;
                const dist = to.norm();
                const step = Math.max(0, Math.min(speedOf(m) * t, dist - 0.6));
                const left = dist - step;
                const keep = isThrower(m) ? k.trident_keep : k.keep;
                worst = Math.min(worst, left - keep);
            }
        }
        // room round where the run ends: no corner
        const end = new Vec3(me.x + dx * reach, me.y, me.z + dz * reach);
        let room = 0;
        for (let a = 0; a < 8; a++) room += runLength(bot, end, -Math.sin(a * Math.PI / 4), -Math.cos(a * Math.PI / 4), 4.2) / 4.2;
        // across the line of the throwers (a trident aimed where RED was goes by)
        let across = 0;
        for (const m of throwers) {
            const to = m.position.minus(me); const l = Math.hypot(to.x, to.z) || 1;
            across += Math.abs((dx * to.z - dz * to.x) / l);
        }
        if (throwers.length) across /= throwers.length;
        // cover: how many trident drowned still see RED where the run ends (a trunk, a mound or a wall between)
        let seen = 0;
        if (throwers.length) {
            const eye = end.offset(0, 1.62, 0);
            for (const m of throwers) if (lineClear(bot, eyeOf(m), eye)) seen++;
        }
        const keep_on = heading === null ? 0 : Math.cos(yaw - heading);
        const score = Math.min(worst, 6) * 1.0 + Math.min(reach, 6) * 0.35 + room * 0.25 + across * (imminent ? 2.0 : 0.5) + keep_on * 1.2 - seen * k.cover;
        if (!best || score > best.score) best = { yaw, score, reach };
    }
    return best;
}

// ---- the bow -----------------------------------------------------------------------------------------------------
/** The look that lands an arrow of `speed` (3 = full draw) on the point, or null (skills.bowAim's search, kept here). */
function aimAt(bot, point, speed = 3) {
    const eye = myEye(bot);
    const dx = point.x - eye.x, dz = point.z - eye.z, dy = point.y - eye.y;
    const dist = Math.hypot(dx, dz);
    const yaw = Math.atan2(-dx, -dz);
    let best = null;
    for (let deg = -60; deg <= 45; deg += 0.25) {
        const pitch = deg * Math.PI / 180;
        let vx = speed * Math.cos(pitch), vy = speed * Math.sin(pitch), x = 0, y = 0, px = 0, py = 0, t = 0;
        while (x < dist && t < 100) { px = x; py = y; x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05; t++; }
        if (x < dist) continue;
        const f = x === px ? 0 : (dist - px) / (x - px);
        const miss = Math.abs(py + (y - py) * f - dy);
        if (!best || miss < best.miss) best = { yaw, pitch, ticks: t, miss };
    }
    return best && best.miss < 0.75 ? best : null;
}
const aimPoint = (e) => e.position.offset(0, (e.height ?? 1.8) * 0.6, 0);
/** An arrow's speed after `ms` of draw (vanilla BowItem.getPowerForTime x 3). */
const arrowSpeed = (ms) => { const c = Math.min(1, ms / 1000); return 3 * Math.min(1, (c * c + 2 * c) / 3); };

/** No friend (companion, golem, villager) within 1.3 blocks of the straight line to the target or 3 blocks past it. */
function friendClear(bot, target) {
    const a = myEye(bot), b = aimPoint(target), d = b.minus(a), len = d.norm() || 1, u = d.scaled(1 / len);
    for (const f of friends(bot)) {
        const c = f.position.offset(0, 0.9, 0).minus(a);
        const along = c.dot(u);
        if (along < 0 || along > len + 3) continue;
        if (c.minus(u.scaled(along)).norm() < 1.3) return false;
    }
    return true;
}

/** Whom to shoot: a drowned with a trident first, then whatever reaches RED soonest. */
function pickTarget(bot, threats, now) {
    const me = bot.entity.position;
    const bow = pick('tactics.bow_safety', BOW_V1);
    return threats.filter(e => e.position.distanceTo(me) <= 36)
        .filter(e => lineClear(bot, myEye(bot), aimPoint(e)) && aimAt(bot, aimPoint(e)) && friendClear(bot, e) && bow.clear(bot, e))
        .map(e => ({ e, rank: (isThrower(e) ? -100 : 0) + Math.max(0, flat(e.position, me) - 2) / speedOf(e) }))
        .sort((a, b) => a.rank - b.rank)[0]?.e ?? null;
}

function cooldownOf(bot) {
    const n = bot.heldItem?.name ?? '';
    if (n.includes('sword')) return 650;
    if (n.includes('_axe')) return /wooden|stone/.test(n) ? 1270 : 1130;
    return 300;
}
function boxDist(bot, e) {
    const eye = myEye(bot), w = (e.width ?? 0.6) / 2, p = e.position, h = e.height ?? 1.8;
    const c = new Vec3(Math.max(p.x - w, Math.min(eye.x, p.x + w)), Math.max(p.y, Math.min(eye.y, p.y + h)), Math.max(p.z - w, Math.min(eye.z, p.z + w)));
    return c.distanceTo(eye);
}

function stopKeys(bot) { for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(c, false); }

/** Cancels a draw without an arrow: the server stops the use when the hotbar slot changes. */
function cancelDraw(bot) {
    const slot = bot.quickBarSlot ?? 0;
    try { bot.setQuickBarSlot((slot + 1) % 9); bot.deactivateItem(); } catch (err) { /* gone */ }
    finally { try { bot.setQuickBarSlot(slot); } catch (err) { /* gone */ } }
}

/**
 * Ms until the first walker can strike, with RED walking (4 blocks a second, the bow up) along the run: each walker
 * closes at its own speed less how much of RED's walk is away from it.
 */
function timeToBlow(threats, me, run) {
    const dx = run ? -Math.sin(run.yaw) : 0, dz = run ? -Math.cos(run.yaw) : 0;
    const walk = run && run.reach >= 2.5 ? 4.0 : run ? 1.5 : 0;
    let t = Infinity;
    for (const e of threats) {
        const ax = me.x - e.position.x, az = me.z - e.position.z, d = Math.hypot(ax, az) || 1;
        const away = walk * Math.max(0, (dx * ax + dz * az) / d);
        t = Math.min(t, Math.max(0, d - 2.2) / Math.max(0.4, speedOf(e) - away));
    }
    return t * 1000;
}

/** Walks (no sprint) in the run's direction whatever way RED looks: the keys relative to the look. */
function walkRelative(bot, run) {
    for (const c of ['forward', 'back', 'left', 'right', 'sprint', 'jump']) bot.setControlState(c, false);
    if (!run) return;
    const rel = Math.atan2(Math.sin(run.yaw - bot.entity.yaw), Math.cos(run.yaw - bot.entity.yaw));
    const c = Math.cos(rel), s = Math.sin(rel);
    if (c > 0.38) bot.setControlState('forward', true);
    if (c < -0.38) bot.setControlState('back', true);
    if (s > 0.38) bot.setControlState('left', true);
    if (s < -0.38) bot.setControlState('right', true);
}

let dbg_n = 0;
const dbg = (msg) => { if (dbg_n++ < 80) console.log(`(lab) kite: ${msg}`); };

// ---- the fight ---------------------------------------------------------------------------------------------------
async function kite(bot, opt) {
    const k = { keep: opt('tactics.kite.keep'), trident_keep: opt('tactics.kite.trident_keep'), min_draw: opt('tactics.kite.min_draw'), max_throwers: opt('tactics.kite.max_throwers'), cover: opt('tactics.kite.cover'), window: Infinity, seeing: 0 };
    bot.modes?.pause?.('unstuck');
    bot.towering = true; // (modes.js self_preservation) no "I'm dying" moveAway: the run here is the getting away
    bot.pathfinder?.setGoal?.(null);
    let draw = null; // {target, at, until}
    let quiet_since = 0, last_swing = 0, last_pick = 0, shots = 0, hits_in_passing = 0, run_since = 0, last_dbg = 0, last_cancel = 0, last_run = null, run_at = 0;
    const began = Date.now();
    try {
        while (!bot.interrupt_code && Date.now() - began < 175000) {
            const now = Date.now();
            if (bot.entity.isInWater || bot.entity.isInLava) return 'in water';
            if (!hasBow(bot) && !draw) return 'no arrows';
            const threats = walkers(bot);
            track(bot, threats, now);
            if (!threats.length) {
                quiet_since ||= now;
                if (now - quiet_since > QUIET_MS) return 'done';
                stopKeys(bot);
                await bot.waitForTicks(1);
                continue;
            }
            quiet_since = 0;
            const me = bot.entity.position;
            spotThrows(bot, now);
            const seeing = throwersInSight(bot);
            k.seeing = seeing.length;
            k.window = throwWindow(bot, now, seeing, seeing.length > k.max_throwers);
            // a new way every 300 ms at most (each turn costs speed), sooner when the way ahead closes
            let run = last_run;
            if (!run || now - run_at >= 300 || runLength(bot, me, -Math.sin(run.yaw), -Math.cos(run.yaw), 2) < 1.4) {
                const nr = chooseRun(bot, threats, now, k);
                if (nr && run && Math.abs(Math.atan2(Math.sin(nr.yaw - run.yaw), Math.cos(nr.yaw - run.yaw))) > 0.5) state.turned++;
                run = last_run = nr; run_at = now;
            }
            const ttc = timeToBlow(threats, me, run); // ms to the first blow, RED walking the run meanwhile
            if (!last_dbg && now - began > 5000) { last_dbg = now; dbg(`t=${Math.round((now - began) / 100) / 10} seeing=${k.seeing} ttc=${Math.round(ttc)} window=${k.window === Infinity ? 'inf' : Math.round(k.window)} near=${threats.length} run=${run ? run.reach.toFixed(1) : 'none'} hp=${Math.round(bot.health)} shots=${shots}`); }

            state.mode = draw ? 'draw' : 'run';
            if (draw) {
                const held = now - draw.at;
                const t = draw.target;
                if (!alive(bot, t) || bot.heldItem?.name !== 'bow') { cancelDraw(bot); draw = null; await bot.waitForTicks(1); continue; }
                // aim, leading it by how it moves while the arrow flies
                const speed = arrowSpeed(Math.max(held + 100, draw.until)); // the arrow's speed when it is let go
                let aim = aimAt(bot, aimPoint(t), speed);
                if (aim) aim = aimAt(bot, aimPoint(t).plus(velocity(t, now).scaled(aim.ticks)), speed) ?? aim;
                if (aim) await bot.look(aim.yaw, aim.pitch, true);
                // walk the run while drawing (no sprint with the bow up): away from the pack, across a throw
                walkRelative(bot, run);
                const danger = ttc < 250 || (draw.window && throwWindow(bot, now, undefined, k.seeing > k.max_throwers) < 100);
                if (held >= draw.until || (danger && held >= 450)) {
                    await pick('tactics.bow_safety', BOW_V1).release(bot, t, { held });
                    shots++;
                    draw = null;
                } else if (danger || (!aim && !aimAt(bot, aimPoint(t), 3))) {
                    cancelDraw(bot);
                    draw = null;
                    last_cancel = Date.now();
                }
                await bot.waitForTicks(1);
                continue;
            }

            // a gap: draw
            // in sight of more trident drowned than max_throwers, a throw is always on its way: no standing to draw
            // (the bow up slows RED to a crawl) unless the throws seen leave a gap
            const budget = Math.min(FULL_DRAW, ttc - 250, k.window - 150);
            if (budget >= k.min_draw && now - last_pick > 100 && now - last_cancel > 300) {
                last_pick = now;
                const target = pickTarget(bot, threats, now);
                if (target) {
                    const bow = bot.inventory.items().find(i => i.name === 'bow');
                    if (bot.heldItem?.name !== 'bow') { try { await bot.equip(bow, 'hand'); } catch (err) { /* next tick */ } }
                    if (bot.heldItem?.name === 'bow') {
                        const a = aimAt(bot, aimPoint(target), arrowSpeed(budget));
                        if (a) await bot.look(a.yaw, a.pitch, true);
                        bot.activateItem();
                        draw = { target, at: Date.now(), until: budget, window: k.window < Infinity };
                        walkRelative(bot, run);
                        await bot.waitForTicks(1);
                        continue;
                    }
                }
            }

            // no gap: a walker in reach is hit in passing (the knockback buys a step), then run
            const close = threats.filter(e => e.name !== 'creeper' && boxDist(bot, e) <= 2.9 && !skills.justHit(bot, e))
                .filter(e => !(/sword/.test(bot.heldItem?.name ?? '') && friends(bot).some(f => f.position.distanceTo(e.position) < 2.5)))
                .sort((a, b) => boxDist(bot, a) - boxDist(bot, b))[0];
            if (close && now - last_swing >= cooldownOf(bot)) {
                const w = skills.bestWeapon(bot, false);
                if (w && bot.heldItem?.type !== w.type) { try { await bot.equip(w, 'hand'); } catch (err) { /* next */ } }
                try { bot.attack(close); skills.noteSwing(bot, close); hits_in_passing++; } catch (err) { /* gone */ }
                last_swing = Date.now();
            }
            if (!run) { stopKeys(bot); await bot.waitForTicks(1); continue; }
            if (heading === null || Math.abs(Math.atan2(Math.sin(run.yaw - heading), Math.cos(run.yaw - heading))) > 0.5) run_since = now;
            heading = run.yaw;
            await bot.look(run.yaw, 0, true);
            bot.setControlState('left', false); bot.setControlState('right', false); bot.setControlState('back', false);
            bot.setControlState('forward', true);
            bot.setControlState('sprint', true);
            // jump up a step; sprint-jump on a long straight run (faster than a baby zombie)
            const ahead = new Vec3(me.x - Math.sin(run.yaw) * 0.9, me.y, me.z - Math.cos(run.yaw) * 0.9);
            const step = standAt(bot, ahead.x, Math.floor(me.y + 0.01), ahead.z);
            bot.setControlState('jump', step !== null && step > Math.floor(me.y + 0.01) || (now - run_since > 300 && run.reach >= 4));
            await bot.waitForTicks(1);
        }
        return 'timeout';
    } finally {
        state.mode = 'off';
        if (draw) cancelDraw(bot);
        stopKeys(bot);
        heading = null;
        bot.towering = false;
        bot.modes?.unpause?.('unstuck');
        note(`${shots} arrows, ${hits_in_passing} hits in passing, ${Math.round((Date.now() - began) / 100) / 10} s, throws seen ${throws_tied} (+${throws_loose} untied)`);
    }
}

/** A trident that has just appeared near a drowned is its throw (looked for every tick: the spawn event's name is not always there yet). */
const seen_tridents = new Set();
let throws_tied = 0, throws_loose = 0;
function spotThrows(bot, now) {
    for (const e of Object.values(bot.entities)) {
        if (!e?.position || seen_tridents.has(e.id)) continue;
        const name = e.name ?? e.displayName ?? '';
        if (!/trident/i.test(name)) continue;
        seen_tridents.add(e.id);
        const by = Object.values(bot.entities).filter(d => d.name === 'drowned' && d.position && d.position.offset(0, 1.5, 0).distanceTo(e.position) < 4)
            .sort((a, b) => a.position.distanceTo(e.position) - b.position.distanceTo(e.position))[0];
        if (by) thrown.set(by.id, now);
        if (by) throws_tied++; else throws_loose++;
    }
}

/** Once per bot: a trident appearing beside a drowned is its throw. */
export function install(bot, { opt }) {
    if (!opt('tactics.kite.on')) return;
    bot.on('entityHurt', (e) => {
        if (e !== bot.entity) return;
        dbg(`hurt ${state.mode} vel=${Math.hypot(bot.entity.velocity.x, bot.entity.velocity.z).toFixed(2)} turned=${state.turned}`);
    });
    bot.on('entityGone', (e) => { tracks.delete(e?.id); thrown.delete(e?.id); first_seen.delete(e?.id); fast.delete(e?.id); });
}

let tried_at = 0;
export async function plan(agent, { bot, now, goes, opt }) {
    if (!opt('tactics.kite.on')) return null;
    if (now - tried_at < 1500) return null;
    if (!bot.entity || bot.entity.isInWater || bot.entity.isInLava || !hasBow(bot)) return null;
    if (skills.armourPoints(bot) > opt('tactics.kite.max_armour')) return null;
    const near = walkers(bot, 32);
    if (!near.length) return null;
    const trident_range = opt('tactics.kite.trident_range');
    const tridents = trident_range > 0 && near.some(e => isThrower(e) && e.position.distanceTo(bot.entity.position) <= trident_range);
    const min_mobs = opt('tactics.kite.min_mobs');
    const pack = min_mobs > 0 && near.filter(e => e.position.distanceTo(bot.entity.position) <= 16).length >= min_mobs;
    if (!tridents && !pack) return null;
    tried_at = now;
    return { owner: goes ? 'aggression' : 'self_defense', message: tridents ? 'Tridents! Keeping on the move and shooting in the gaps.' : 'Too many to stand among. Running and shooting.', run: async () => {
        const how = await kite(bot, opt);
        note(how);
        tried_at = Date.now();
    } };
}

export const _test = { arrowSpeed, aimAt, speedOf };
