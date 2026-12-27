// (lab) creeper-duel v2 (Designer, 2026-12-27; tests/arena/options/creeper-duel.json): a creeper is killed with the
// sword, not left to blow itself up.
//
// v1 is today's creeper handling in skills.meleeFight: with the fuse lit RED walks backwards until it is out (7.5
// blocks), and between swings he stands off beyond 4.2; with a shield and a fuse lit for 800 ms within 5 blocks he
// faces it behind the shield until it goes off. A creeper lights at under 3 blocks, which is inside RED's reach, so
// v1 nearly never strikes it before the fuse is lit and then backs off at a walk: the creeper (which stands still
// while it swells) goes off 6-7 blocks from him, or on his shield. A creeper that blows itself up is nobody's kill.
// Archers reference (time scale 10): creeper_skeleton with a weapon cleared 2/2 in only 218 of 745 fights; 461 cleared
// with 1 kill of 2 (the skeleton), the creeper blown up on the shield (iron+: ~50 damage blocked) or off at 6.8 blocks
// (wood/stone: 0 damage dealt to it in the median fight). Each costs 0.25 of the north star (kills are 0.5). Replay
// reference creeper_skeleton|stone|open|noblocks|none: one blow at 2.9 blocks (lit), back off at ~3 blocks/s, boom at 6.8.
//
// Vanilla (1.21, hard): the creeper's SwellGoal lights the fuse when its target is within 3 blocks, holds the creeper
// still while it swells, keeps swelling while the target is within 7 and in sight, and swells back down (one tick a
// tick) past 7; 30 ticks of swell (1.5 s) and it goes off. Its 20 hp take 3-5 sword blows.
//
// v2 (only for a creeper on about RED's level; everything else falls through to v1's code):
//   - RED strikes it at the edge of his reach (3.3 blocks centre to centre), before it is within its 3: the blow
//     throws it back and it has to walk in again, unlit, while the sword recovers. Between blows he waits facing it
//     (backs off when it is inside 4.2 with the sword still recovering), and walks in on one that hangs back.
//   - lit (RED keeps his own count of its swell): a young fuse is struck if the sword is ready (the knockback helps),
//     then RED turns and sprints straight away until he is past 7.6 blocks, where the fuse burns back down; he does not
//     walk backwards at a crawl. Then he comes back for the next blow.
//   - a fuse too far gone (late_ms) close by: one blow that kills it is struck; else with a shield he faces it behind
//     the shield (as v1), without one he runs.
import Vec3 from 'vec3';
import { opt } from '../index.js';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const FUSE_MS = 1500;
const STRIKE_AT = 3.3;   // centre to centre, horizontal: eye to its box ~3.0, what the server takes
const SAFE_AT = 7.6;     // past 7 it swells back down
const late = () => Number(opt('tactics.creeper_duel.late_ms') ?? 900);
let logged = 0;
const note = (msg) => { if (logged++ < 60) console.log(`(lab) creeper-duel: ${msg}`); };

const WEAPON_DAMAGE = { wooden: 4, golden: 4, stone: 5, iron: 6, diamond: 7, netherite: 8 };
function blowDamage(bot) {
    const name = bot.heldItem?.name ?? '';
    const base = WEAPON_DAMAGE[name.split('_')[0]] ?? 4;
    if (name.endsWith('_sword')) return base;
    if (name.endsWith('_axe')) return base + 3;
    return 1;
}

/** RED's own count of the creeper's swell (ms), from its fuse flag (metadata 16) between two looks. */
function swell(c, now) {
    const lit = (c.metadata?.[16] ?? -1) > 0;
    const gap = c._duel_at ? Math.max(0, now - c._duel_at) : 0;
    c._duel_at = now;
    if (gap > 500) { c._duel_swell = lit ? 300 : 0; return { lit, swell: c._duel_swell }; } // not looked at for a while (another target): a guess
    const dt = gap;
    c._duel_swell = Math.max(0, Math.min(FUSE_MS, (c._duel_swell ?? 0) + (lit ? dt : -dt)));
    return { lit, swell: c._duel_swell };
}

/** The way straight away from the creeper (or the nearest turn off it) with footing for two steps, as a yaw; null if none. */
function wayOut(bot, c, ctx) {
    const me = bot.entity.position;
    const away = new Vec3(me.x - c.position.x, 0, me.z - c.position.z);
    if (away.norm() < 0.05) away.x = 1;
    const base = Math.atan2(away.x, away.z);
    for (const turn of [0, 0.5, -0.5, 1.0, -1.0, 1.5, -1.5]) {
        const a = base + turn;
        const dir = new Vec3(Math.sin(a), 0, Math.cos(a));
        if (ctx.safeToStand(bot, me.plus(dir.scaled(0.7))) && ctx.safeToStand(bot, me.plus(dir.scaled(1.4))) && ctx.safeToStand(bot, me.plus(dir.scaled(2.2))))
            return Math.atan2(-dir.x, -dir.z); // mineflayer yaw: facing -sin(yaw), -cos(yaw)
    }
    return null;
}

function keys(bot, k = {}) {
    for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(c, !!k[c]);
    return k;
}

/**
 * One pass of meleeFight's loop against a creeper. Returns null to leave the pass to v1's code, or
 * {swung, k (the keys it pressed)} when it was taken (the caller sleeps and goes round).
 * ctx: {dist, dy, now, last_swing, cooldown, shield (has one in the off hand), raise(), lower(), safeToStand,
 *       weaponInHand(), noteSwing()}
 */
async function step(bot, c, ctx) {
    const { dist, dy, now } = ctx;
    if (Math.abs(dy) > 2) return null;
    const { lit, swell: s } = swell(c, now);
    const ready = now - ctx.last_swing >= ctx.cooldown;
    const hp = typeof c.metadata?.[9] === 'number' ? c.metadata[9] : 20;
    const look = () => bot.lookAt(c.position.offset(0, (c.height ?? 1.7) * 0.8, 0), true);
    const strike = async (why) => {
        ctx.lower();
        keys(bot);
        await ctx.weaponInHand();
        await look();
        bot.attack(c); ctx.noteSwing();
        note(`strike (${why}) d${dist.toFixed(1)} lit ${lit} swell ${Math.round(s)} hp ${hp}`);
        return { swung: true, k: {} };
    };
    const run = async () => {
        ctx.lower();
        const yaw = wayOut(bot, c, ctx);
        if (yaw === null) return null;
        await bot.look(yaw, 0, true);
        return { swung: false, k: keys(bot, { forward: true, sprint: true }) };
    };

    // a fuse too far gone to get out of: one blow that kills it, else the shield, else run all the same
    if (lit && s >= late() && dist < 6) {
        if (ready && dist <= STRIKE_AT && hp <= blowDamage(bot)) return strike('last blow');
        if (ctx.shield) {
            keys(bot);
            await look();
            ctx.raise();
            bot.shielding_creeper = true;
            return { swung: false, k: {} };
        }
        const r = await run();
        if (r) return r;
        if (ready && dist <= STRIKE_AT) return strike('cornered');
        return null;
    }
    bot.shielding_creeper = false;
    // in reach and the sword ready: strike, lit or not (a young fuse: the blow throws it back, then RED runs)
    if (ready && dist <= STRIKE_AT) return strike(lit ? 'young fuse' : 'edge of reach');
    // lit: out past 7, at a sprint, so the fuse burns back down
    if (lit && dist < SAFE_AT) {
        const r = await run();
        if (r) return r;
        return null; // nowhere to run: v1's way (backs off where it can, strikes when boxed in)
    }
    ctx.lower();
    // the sword still recovering and the creeper near its 3: keep it off, facing it
    if (!ready && dist < 4.2) {
        await look();
        const yaw = bot.entity.yaw;
        const back = new Vec3(Math.sin(yaw), 0, Math.cos(yaw));
        const me = bot.entity.position;
        const can = ctx.safeToStand(bot, me.plus(back.scaled(0.7))) && ctx.safeToStand(bot, me.plus(back.scaled(1.4)));
        return { swung: false, k: keys(bot, { back: can }) };
    }
    // unlit, out of reach: let it walk in, facing it; walk in (no sprint) on one that is not coming
    if (dist < SAFE_AT) {
        await look();
        const coming = c._duel_last_d !== undefined && c._duel_last_d - dist > 0.02;
        c._duel_last_d = dist;
        const me = bot.entity.position, yaw = bot.entity.yaw;
        const ahead = new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
        const step_in = ready && !coming && dist > STRIKE_AT + 0.4 && ctx.safeToStand(bot, me.plus(ahead.scaled(0.8)));
        return { swung: false, k: keys(bot, { forward: step_in }) };
    }
    return null; // far: v1's approach
}

export const versions = {
    'tactics.creeper_duel': {
        v2: { step, keys },
    },
};
