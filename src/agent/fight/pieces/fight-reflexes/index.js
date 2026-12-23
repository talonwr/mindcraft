// (lab) fight-reflexes (Designer, 2026-12-23; tests/arena/options/fight-reflexes.json): the five fight reflexes the
// live RED got after his deaths of 2026-12-22 (mindcraft commit 4ce1452, branch harness), ported as five separate
// version switches so the lab can try them one at a time or together. Each is "v1" by default: today's code, the
// call sites in combat.js / skills.js pick it (skills.FOE_V1, WEAPON_V1, RANGED_V1, ARCHER_RUSH_V1, DEFEND_V1).
//   tactics.neutral_restraint  v2: no hit on a calm neutral mob / golem / daylight spider     (foes.js)
//   tactics.defend_companion   v2: stand up for a friend (the companion) under attack within 16 (friend.js)
//   tactics.best_weapon        v2: the best weapon on every swing                              (weapons.js)
//   tactics.archer_rush        v2: rush a near archer when there is no cover                  (archers.js)
//   tactics.drowned_trident    v2: a drowned is a shooter only with a trident in hand          (below)
// The fifth only changes RED's reading of a drowned, not the arena's mobs (in the arena every drowned holds a trident,
// scenarios.js HELD; so v2 differs there only where RED does not see the trident it holds).
import * as foes from './foes.js';
import * as friend from './friend.js';
import * as weapons from './weapons.js';
import * as archers from './archers.js';

const RANGED_MOBS = ['skeleton', 'stray', 'bogged', 'pillager', 'blaze', 'ghast', 'witch', 'drowned'];
/** Whether a mob fights from range. A drowned does only with a trident in hand: most carry none and fight like a zombie. */
export function isRangedMob(e) {
    if (!e || !RANGED_MOBS.includes(e.name)) return false;
    if (e.name !== 'drowned') return true;
    return e.heldItem?.name === 'trident' || e.equipment?.[0]?.name === 'trident' || e.equipment?.[1]?.name === 'trident';
}

/** Once per bot: the damage bookkeeping (foes.js). On its own it changes nothing. */
export function install(bot) {
    foes.install(bot);
}

export const versions = {
    'tactics.neutral_restraint': { v2: { foe: foes.isFoe, told: foes.noteFoe, strikeOk: foes.strikeOk } },
    'tactics.defend_companion': { v2: { find: friend.friendUnderAttack, plan: friend.plan } },
    'tactics.best_weapon': { v2: {
        bestWeapon: weapons.bestWeapon, equipHighestAttack: weapons.equipHighestAttack, hasMeleeWeapon: weapons.hasMeleeWeapon,
        weaponInHand: weapons.weaponInHand, chaseMovements: weapons.chaseMovements, strikeEquip: weapons.strikeEquip, enter: weapons.enter,
    } },
    'tactics.archer_rush': { v2: { walkJustBegun: archers.walkJustBegun, rushNow: archers.rushNow, runsOn: archers.runsOn } },
    'tactics.drowned_trident': { v2: isRangedMob },
};
