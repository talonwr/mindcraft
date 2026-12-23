// (lab) fight-reflexes, tactics.defend_companion v2: stand up for a friend. Ported from the live RED (mindcraft commit
// 4ce1452, 2026-12-22: RED walked on past a zombie that was hitting talonwr; he only ever knew what was after himself).
// v1 fights only what is after the bot. v2: a hostile mob that hurt a friend in the last six seconds (the damage
// event names its source), or is charging within three blocks of one and nearer them than the bot, within 16 blocks,
// is gone to and fought (combat.js, before the bot's own fight when nothing is within 4 blocks of it). Friends:
// settings.friends + settings.only_chat_with (+ the player followed / led, when the live code marks one); with no list,
// any player: in the arena, the companion.
// Left out of the port: live goToPlayer / followEntity changes (modes left on while walking to a player, the escort
// mark). Nothing is ever commanded in an arena fight, so they could not be measured here.
import * as skills from '../../../library/skills.js';
import * as world from '../../../library/world.js';
import { isHostile, isNeutral } from '../../../library/mobs.js';
import settings from '../../../settings.js';
import { pick } from '../index.js';
import { isOwnFoe, isProvokedOnly, attackerOf } from './foes.js';

// the bot's own reading of a mob, as the other switches have it (each v1 unless switched)
const ranged = (e) => pick('tactics.drowned_trident', skills.RANGED_V1)(e);
const foe = (e) => pick('tactics.neutral_restraint', skills.FOE_V1).foe(e);

/** The players the bot stands up for, or null for any. */
export function friendNames(agent) {
    const bot = agent.bot;
    const listed = [...(settings.friends ?? []), ...(settings.only_chat_with ?? [])].filter(name => typeof name === 'string');
    if (listed.length === 0) return null;
    const names = new Set(listed);
    if (bot.escorting && bot.escorting.until > Date.now()) names.add(bot.escorting.name);
    if (bot.lead_walk?.player) names.add(bot.lead_walk.player);
    return names;
}

/**
 * A hostile mob within `range` attacking a friend within `range` of the bot, as { mob, player }, or null. Not a
 * creeper (a hit only lights it), not a neutral mob or golem unless it has gone for the bot (a hit brings the rest),
 * not one in the air or with no short walk to it, not when the bot is too hurt to fight, and not a shooter when the
 * bot has nothing but its fists.
 */
export async function friendUnderAttack(agent, range = 16, easyPath = world.isEasyPath) {
    const bot = agent.bot;
    if (!bot.entity || bot.health < skills.RETREAT_HEALTH + 2) return null;
    const armed = skills.hasMeleeWeapon(bot);
    if (!armed && bot.health < 14) return null;
    const me = bot.entity.position;
    const names = friendNames(agent);
    const isFriend = (player) => !!player && player !== bot.entity && player.type === 'player' && !!player.username
        && player.username !== bot.username && (!names || names.has(player.username)) && player.position.distanceTo(me) <= range;
    const players = Object.values(bot.players ?? {}).map(p => p.entity).filter(isFriend);
    if (players.length === 0) return null;
    let best = null, best_distance = Infinity;
    for (const mob of Object.values(bot.entities)) {
        if (!mob || mob === bot.entity || mob.type === 'player' || mob.isValid === false || mob.name === 'creeper') continue;
        const distance = mob.position.distanceTo(me);
        if (distance > range || distance >= best_distance || !isHostile(mob)) continue;
        const struck = attackerOf(mob);
        let victim = struck ? players.find(p => p.username === struck) : null;
        if (!victim && (Number(mob.metadata?.[15] ?? 0) & 4) !== 0) // charging: the aggressive flag
            victim = players.find(p => p.position.distanceTo(mob.position) < 3 && p.position.distanceTo(mob.position) < distance);
        if (!victim) continue;
        if ((isNeutral(mob) || isProvokedOnly(mob)) && !isOwnFoe(mob)) continue;
        if (!armed && ranged(mob)) continue;
        if (skills.aloft(bot, mob) || skills.inMidAir(bot, mob)) continue;
        best = { mob, player: victim.username };
        best_distance = distance;
    }
    if (!best) return null;
    if (!await easyPath(bot, best.mob, ranged(best.mob) ? 3 : 1)) return null;
    return best;
}

const alive = (bot, e) => !!e && bot.entities[e.id] === e && e.isValid !== false && !(typeof e.metadata?.[9] === 'number' && e.metadata[9] <= 0);

/**
 * Goes to the mob and fights it (skills' meleeFight), best weapon in hand, until it is dead, gone, 24 blocks behind,
 * or 30 seconds have passed. Whatever goes for the bot itself meanwhile is fought first. True when the mob is dead.
 */
export async function defendPlayer(bot, mob, player, retreat_health = skills.RETREAT_HEALTH) {
    bot.modes.pause('self_defense');
    bot.modes.pause('aggression');
    bot.modes.pause('cowardice');
    const start = Date.now();
    try { const w = skills.bestWeapon(bot); if (w && bot.heldItem !== w) await bot.equip(w, 'hand'); } catch (err) {/* the swing takes it in hand */}
    const level = (e) => Math.abs(e.position.y - bot.entity.position.y) < 2.5;
    const choose = () => {
        if (Date.now() - start > 30000) return null;
        const creeper = world.getNearestEntityWhere(bot, e => e.name === 'creeper' && level(e), 4);
        if (creeper) return creeper;
        const at_me = world.getNearestEntityWhere(bot, e => foe(e) && e !== mob && level(e) && !skills.aloft(bot, e), 3);
        if (at_me) return at_me;
        return alive(bot, mob) && mob.position.distanceTo(bot.entity.position) < 24 ? mob : null;
    };
    const outcome = await skills.PIECE_INTERNALS.meleeFight(bot, choose, retreat_health);
    if (outcome === 'interrupted' || bot.interrupt_code) return false;
    if (outcome === 'hurt') {
        skills.log(bot, `Stopped fighting the ${mob.name} that was attacking ${player} at ${Math.round(bot.health)} health, too hurt to go on.`);
        return false;
    }
    if (!alive(bot, mob)) {
        skills.log(bot, `Killed the ${mob.name} that was attacking ${player}.`);
        return true;
    }
    skills.log(bot, `The ${mob.name} that was attacking ${player} got away.`);
    return false;
}

/** combat.js: the round's plan for a friend found by friendUnderAttack. */
export function plan(agent, friend, owner) {
    return { owner, message: `Defending ${friend.player} from the ${friend.mob.name}!`, run: async () => {
        await defendPlayer(agent.bot, friend.mob, friend.player, skills.RETREAT_HEALTH);
    } };
}
