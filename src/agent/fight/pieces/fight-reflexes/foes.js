// (lab) fight-reflexes, tactics.neutral_restraint v2: no hit on a calm neutral mob. Ported from the live RED (mindcraft
// commit 4ce1452, 2026-12-22: on a long goTo RED struck an enderman in passing and the enderman killed him).
// v1 strikes whatever mc.isHostile says, and isHostile counts an angry neutral mob as an enemy whoever it is angry
// with: right for keeping away from it, wrong for hitting it. v2 (isFoe) strikes, of the bot's own accord, a hostile
// mob; but a neutral one (enderman, piglin, zombified piglin, wolf, bee, llama, polar bear, panda, dolphin, goat), a
// golem, and a spider in daylight only once it has hurt the bot or the bot was told to attack it (noteFoe).
//
// The bookkeeping lives here, not in mobs.js (which this piece may not change): install(bot) listens for the same
// damage events mobs.watchAggro does. It also keeps which player each mob was last seen to hurt, for
// tactics.defend_companion (attackerOf). Keeping it changes nothing by itself.
import { isHostile, noteAggro } from '../../../library/mobs.js';

const NEUTRAL = ['zombified_piglin', 'enderman', 'piglin', 'wolf', 'bee', 'polar_bear', 'llama', 'trader_llama', 'panda', 'dolphin', 'goat'];
// struck only once they have gone for the bot itself: the neutral ones, a piglin whatever the bot wears (a hit brings
// the whole group), the golems (that fight is not won)
const PROVOKED_ONLY = new Set([...NEUTRAL, 'piglin', 'iron_golem', 'snow_golem']);
export const isProvokedOnly = (mob) => PROVOKED_ONLY.has(mob?.name);

const foe_until = new Map();     // entity id -> until when it counts as after the bot itself
const struck_player = new Map(); // mob id -> { player, at }: the last player it was seen to hurt
let the_bot = null;              // the one bot of this process, for the light and the time of day

/** Once per bot (pieces.install). */
export function install(bot) {
    the_bot = bot;
    bot.on('entityHurt', (entity, source) => {
        if (!source || source === bot.entity || source.type === 'player') return;
        if (entity === bot.entity) noteFoe(source);
        else if (entity?.type === 'player' && entity.username) struck_player.set(source.id, { player: entity.username, at: Date.now() });
    });
    bot.on('entityGone', (entity) => { foe_until.delete(entity?.id); struck_player.delete(entity?.id); });
}

/** Marks a mob as the bot's own enemy (it hurt the bot, or the bot was told to attack it); and as angry (mobs.noteAggro), as v1 did. */
export function noteFoe(entity, ms = 45000) {
    if (entity?.id === undefined) return;
    noteAggro(entity, ms);
    foe_until.set(entity.id, Math.max(foe_until.get(entity.id) ?? 0, Date.now() + ms));
}

/** True for a mob that has gone for the bot itself within the time noteFoe gave it. */
export function isOwnFoe(mob) {
    return (foe_until.get(mob?.id) ?? 0) > Date.now();
}

/** A spider in the light of day, which leaves players alone unless it is hit. */
export function isCalmSpider(mob, bot = the_bot) {
    if (mob?.name !== 'spider' || !bot?.time || !mob.position) return false;
    try {
        const time = bot.time.timeOfDay ?? 6000;
        if (time >= 12500 && time <= 23500) return false; // night
        if (bot.isRaining && bot.thunderState > 0) return false;
        const at = mob.position.offset(0, 0.5, 0).floored();
        const sky = bot.world?.getSkyLight?.(at);
        return typeof sky === 'number' ? sky >= 12 : true;
    } catch (err) {
        return false;
    }
}

/** A mob the bot may strike of its own accord (the v2 of mc.isHostile at every strike / pick site). */
export function isFoe(mob) {
    if (!isHostile(mob)) return false;
    if (!PROVOKED_ONLY.has(mob.name) && !isCalmSpider(mob)) return true;
    return isOwnFoe(mob);
}

/** combat.js strike() and the hit-in-passing sites: a foe, or a slime / magma cube (combat.js swipes at those in reach). */
export function strikeOk(mob) {
    return isFoe(mob) || mob?.name === 'slime' || mob?.name === 'magma_cube';
}

/** The player a mob has just hurt (within `ms`), or null: the server tells every client near of each blow and its source. */
export function attackerOf(mob, ms = 6000) {
    const struck = mob && struck_player.get(mob.id);
    return struck && Date.now() - struck.at < ms ? struck.player : null;
}
