// (lab) swing-safety v2 (Designer, 2026-12-25; tests/arena/options/swing-safety.json): RED's sword swing must not
// sweep into the companion or an iron golem.
//
// v1 is today's swing: bot.attack(target) at every call site (skills.js, combat.js, reflexes.js, pieces). With a sword
// a full-strength blow on the ground, neither a sprint hit nor a crit, is a sweep: the server also hurts every living
// thing in the target's box grown 1 block sideways and 0.25 up/down within 3 blocks of RED - the companion and
// golems too. One such tick scores the fight 0. The reference shows it: in the melee groups no fight with bare hands
// (tier none) ever hit the companion or a golem, but with a sword (wood..netherite) about 5% of companion fights hit
// the companion and ~2.5% of all fights a golem (melee-heavy reference: 111 + 73 of 2,700 fights scored 0 that way;
// melee-heavy-bow 175 + 135).
//
// v2 wraps bot.attack once (install): when RED holds a sword and a friend
// (another player not in spectator, an iron/snow golem, a villager) is in or near the sweep box, the blow is sent as a
// sprint hit: start_sprinting goes out right before the attack packet (the server sets its knockback flag, which rules
// the sweep out), and stop_sprinting after it unless RED was sprinting anyway. The packet is written even when
// mineflayer thinks RED sprints already, since the server drops sprinting after every sprint hit. The blow itself is
// the same (full damage, a little more knockback); only the sweep is gone. With no friend near nothing changes.
import { opt } from '../index.js';

const FRIENDS = new Set(['iron_golem', 'snow_golem', 'villager']);
const margin = () => Number(opt('tactics.swing_safety.margin') ?? 0.6);
let logged = 0;
const note = (msg) => { if (logged++ < 40) console.log(`(lab) swing-safety: ${msg}`); };

function isFriend(bot, e) {
    if (!e || e === bot.entity || !e.position || e.isValid === false) return false;
    if (e.type === 'player') {
        const p = e.username ? bot.players?.[e.username] : null;
        return p?.gamemode !== 3; // the arena camera is a spectator: a sweep never touches it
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

function sprintPacket(bot, on) {
    bot._client.write('entity_action', {
        entityId: bot.entity.id,
        actionId: bot.supportFeature('entityActionUsesStringMapper') ? (on ? 'start_sprinting' : 'stop_sprinting') : (on ? 3 : 4),
        jumpBoost: 0,
    });
}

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
    bot.attack = function (target, ...rest) {
        let friend = null;
        // on the ground or not: the client's onGround may be a tick off the server's
        try { friend = sweeps(bot) ? friendInSweep(bot, target) : null; } catch (err) { friend = null; }
        if (!friend) return attack.call(bot, target, ...rest);
        const was = !!bot.controlState?.sprint;
        try { sprintPacket(bot, true); } catch (err) { /* not connected: the plain blow */ }
        note(`sprint hit on ${target?.name} (${friend.username ?? friend.name} by it)`);
        try { return attack.call(bot, target, ...rest); }
        finally { if (!was) try { sprintPacket(bot, false); } catch (err) { /* gone */ } }
    };
}
