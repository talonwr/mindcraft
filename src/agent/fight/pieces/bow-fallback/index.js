// (lab) bow-fallback v2 (Designer, 2026-12-24; board #3103): what RED does once bow-safety v2 has refused a shot
// because a friend (the companion, a golem, a villager) is near the arrow's arc.
//
// With bow_safety v2, golem_horde_bow lost 0.12 to the reference on the same seeds (loop-0357; RED dead in ~4 s on
// mbp-boss, the zombies alive), worst with no melee weapon. The golem fights the very zombies RED aims at, so it is
// near nearly every arc and v2 refuses nearly every shot; the refusal is right, what came after it was not:
//  - attackEntity -> shootUntilDead without a sword (look_for_shot) took a friend in the line for a blocked shot and
//    went looking for another spot: up to 8 random walks of 3 s among the horde, never hitting back, then gave the
//    attack up ("Could not get a shot"), and the next round began it again;
//  - combat.js still chose "shoot it on its way" (walkersToShoot has no friend check): shootFlyers found no target
//    the friend check passes and ended at once, round after round, while the horde closed in (a replay: 2.4 s idle,
//    empty-handed, with the zombies 6-12 blocks off).
// v2 (only with tactics.bow_safety.version "v2"; with bow_safety v1 no shot is refused and this does nothing):
//   friend(bot, entity, shot_ok)  shootUntilDead: refused only by the friend check (blocks and aim are fine) ->
//                                 'friend', and attackEntity fights it by hand at once (bare-handed too)
//   shootable(bot, e)             walkersToShoot: a walker a friend stands in front of is not one to shoot, so
//                                 combat.js leaves it to the melee instead of starting a shooter that does nothing
import { opt } from '../index.js';
import { versions as bowSafety } from '../bow-safety/index.js';

const safetyOn = () => opt('tactics.bow_safety.version') === 'v2';
const friendClear = (bot, e) => bowSafety['tactics.bow_safety'].v2.clear(bot, e);

function friend(bot, entity, shot_ok) {
    return safetyOn() && !!shot_ok() && !friendClear(bot, entity);
}

function shootable(bot, e) {
    return !safetyOn() || friendClear(bot, e);
}

export const versions = {
    'tactics.bow_fallback': {
        v2: { friend, shootable },
    },
};
