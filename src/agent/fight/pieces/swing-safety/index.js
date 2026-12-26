// (lab) swing-safety v2 (Designer, 2026-12-25; tests/arena/options/swing-safety.json): RED's sword swing must not
// sweep into the companion or an iron golem.
//
// v1 is today's swing: bot.attack(target) at every call site (skills.js, combat.js, reflexes.js, pieces). With a sword
// a full-strength blow while standing on the ground (and not a crit) is a sweep: the server also hurts every living
// thing in the target's box grown 1 block sideways and 0.25 up/down within 3 blocks of RED - the companion and golems
// too. One such tick scores the fight 0. The reference shows it: in the melee groups no fight with bare hands (tier
// none) ever hit the companion or a golem, but with a sword (wood..netherite) about 5% of companion fights hit the
// companion and ~2.5% of all fights a golem (melee-heavy reference: 111 + 73 of 2,700 fights scored 0 that way;
// melee-heavy-bow 175 + 135). Since 1.21 a sprint hit no longer rules the sweep out (NeoForge SweepAttackEvent lists
// the vanilla rules: full strength, no crit, on the ground, slow, a sword), and smokes with sprint hits still hit the
// companion; only a blow from the air is sure not to sweep.
//
// v2 wraps bot.attack once (install): when RED holds a sword and a friend (another player not in spectator, an
// iron/snow golem, a villager) is in or near the sweep box, a blow from the ground is not sent; RED jumps instead and
// the blow goes out from the air (a crit too when falling and not sprinting) a few ticks later, if the target is still in reach and
// the friend still near it (else as a plain blow if the friend has left; given up after ~0.7 s). A blow already in
// the air goes out at once. With no friend near nothing changes.
import { opt } from '../index.js';

const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager']);
const margin = () => Number(opt('tactics.swing_safety.margin') ?? 1.0);
let logged = 0;
const note = (msg) => { if (logged++ < 40) console.log(`(lab) swing-safety: ${msg}`); };

function isFriend(bot, e) {
    if (!e || e === bot.entity || !e.position || e.isValid === false) return false;
    if (e.type === 'player') {
        const p = e.username ? bot.players?.[e.username] : null;
        return !!p && p.gamemode !== 3; // the arena camera is a spectator: a sweep never touches it (unknown: not counted)
    }
    return FRIENDS.has(e.name);
}

function box(e, grow = 0, growY = grow) {
    const w = (e.width ?? 0.6) / 2, h = e.height ?? 1.8, p = e.position;
    return { x0: p.x - w - grow, x1: p.x + w + grow, y0: p.y - growY, y1: p.y + h + growY, z0: p.z - w - grow, z1: p.z + w + grow };
}
const overlap = (a, b) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0 && a.z0 < b.z1 && a.z1 > b.z0;

/** The friend a sweep off this target would catch (the server's box plus the margin, within reach of RED), or null. */
export function friendInSweep(bot, target) {
    if (!target?.position) return null;
    const m = margin();
    const zone = box(target, 1.0 + m, 0.25 + m);
    const me = bot.entity.position;
    for (const e of Object.values(bot.entities)) {
        if (e === target || !isFriend(bot, e)) continue;
        if (e.position.distanceTo(me) > 3 + m + 1) continue;
        if (overlap(zone, box(e))) return e;
    }
    return null;
}

const sweeps = (bot) => /_sword$/.test(bot.heldItem?.name ?? '');

const REACH = 3.6;
const inReach = (bot, t) => t?.isValid !== false && bot.entities[t?.id] === t
    && bot.entity.position.offset(0, 1.62, 0).distanceTo(t.position.offset(0, (t.height ?? 1.8) / 2, 0)) <= REACH;

/** Once per bot: the guarded swing (only with tactics.swing_safety.version v2). The pieces install right after
 *  initBot, before mineflayer's plugins have put bot.attack on the bot: then it is wrapped at spawn. */
export function install(bot) {
    if (opt('tactics.swing_safety.version') !== 'v2') return;
    if (typeof bot.attack === 'function') wrap(bot);
    else bot.once('spawn', () => wrap(bot));
}

function wrap(bot) {
    const attack = bot.attack;
    if (bot._swingSafety || typeof attack !== 'function') { if (!bot._swingSafety) note('no bot.attack to guard'); return; }
    bot._swingSafety = true;
    console.log(`(lab) swing-safety: on (margin ${margin()})`);
    let air = 0;          // physics ticks since RED left the ground (the server has heard onGround=false from the 2nd)
    let pending = null;   // {target, rest, ticks}: the blow waiting for RED to be in the air
    const aloft = () => !bot.entity.onGround && air >= 2;
    /** Every way out of a waiting blow lets go of the jump key it pressed. */
    const clear = () => { pending = null; bot.setControlState('jump', false); };
    bot.on('physicsTick', () => {
        air = bot.entity?.onGround ? 0 : air + 1;
        if (!pending) return;
        const p = pending;
        p.ticks++;
        if (p.ticks === 3) bot.setControlState('jump', false); // one jump
        if (!inReach(bot, p.target)) { clear(); note(`blow dropped: ${p.target?.name} out of reach`); return; }
        let friend = null;
        try { friend = sweeps(bot) ? friendInSweep(bot, p.target) : null; } catch (err) { friend = null; }
        if (!friend || (aloft() && (bot.entity.velocity.y < 0 || air >= 4))) {
            clear();
            try { attack.call(bot, p.target, ...p.rest); } catch (err) { /* gone */ }
            return;
        }
        if (p.ticks > 14) { clear(); note(`blow dropped: no jump (${friend.username ?? friend.name} by ${p.target?.name})`); }
    });
    bot.attack = function (target, ...rest) {
        let friend = null;
        try { friend = sweeps(bot) ? friendInSweep(bot, target) : null; } catch (err) { friend = null; }
        if (!friend || aloft()) return attack.call(bot, target, ...rest);
        if (pending) return; // one blow waits at a time
        pending = { target, rest, ticks: 0 };
        bot.setControlState('jump', true);
        note(`blow from the air on ${target?.name} (${friend.username ?? friend.name} by it)`);
    };
}
