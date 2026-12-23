// (lab) fight-reflexes, tactics.archer_rush v2: rush a near archer. Ported from the live RED (mindcraft commit
// 4ce1452, 2026-12-22: RED stood still at 4 health under a skeleton, "at a run" on a walk that had just taken up
// again after a reflex, and died there).
// v1: a walk counts as a run for its first 2.5 s whatever happens; a hurt bot with an archer in sight gets away when
// it can. v2:
//   - walkJustBegun: a walk that has only just begun is not "a run" while the bot is being hurt (hit in the last 3 s)
//   - rushNow: an archer within 10 blocks with a way to it, a melee weapon, at least 3 health and nowhere near to get
//     out of its sight is fought, not run from (running across the open is an arrow a second in the back): a bot
//     standing, or badly hurt, turns on it, and badly hurt it counts as cornered for 8 s (no retreat)
//   - runsOn: a bot that turns on the archer is not "at a run" for the hit-in-passing branch
// In the arena RED is never on a walk (nothing is commanded), so what changes there is the second part: hurt, with
// an archer near and no cover, he fights it instead of getting away.
import * as skills from '../../../library/skills.js';

export function walkJustBegun(bot, now, since) {
    return now - since < 2500 && !(now - bot.lastDamageTime < 3000);
}

/** ctx: combat.work's { outmatched, archer_vis, enemy, far_shooter, path_clear, moving }. */
export function rushNow(bot, { outmatched, archer_vis, enemy, far_shooter, path_clear, moving }) {
    const rush_archer = !outmatched && !!archer_vis && enemy === archer_vis && enemy !== far_shooter && path_clear && skills.hasMeleeWeapon(bot)
        && bot.entity.position.distanceTo(enemy.position) <= 10 && bot.health >= 3 && skills.nowhereToHide(bot);
    // a bot getting on at a healthy run goes on as before (it is out of range in seconds); one that is standing, or badly hurt, turns on the archer
    return rush_archer && (!moving || bot.health < skills.RETREAT_HEALTH);
}

export function runsOn(running, rush_now) {
    return running && !rush_now;
}
