// (lab) arrow-guard v2 (Designer, 2026-12-28; tests/arena/options/arrow-guard.json): the shield's arrow guard
// knows crossbows.
//
// v1 is today's nextArrow (skills.js): which archer's arrow is due soonest, from skeletons' bow draws only. Its
// three callers raise the shield at that archer when the arrow is near (meleeFight and doorFight at due <= 700 ms,
// the flight from danger at <= 600). Pillagers are not in it, so behind a shield RED walks into pillager bolts with
// the shield down: the archers group's reference retest (loop-1128), pillagers in iron / diamond / netherite (the
// tiers with a shield) took 4-8 pillager hits a fight, blocked little, and about 30% of those fights died "shot by
// pillager".
//
// v2: skeletons exactly as v1 (v1's own function); pillagers added with the vanilla crossbow cycle
// (RangedCrossbowAttackGoal): it charges for 25 ticks (the "using an item" flag, metadata 8 bit 1, and the pillager's
// own charging flag, 17), then waits 20-39 ticks with the bolt loaded, then fires the moment it sees its target and
// at once starts charging again. So:
//   - charging: the bolt is at least a second and a quarter away: nothing to do
//   - the charge seen ending: the bolt can come from 1 s after until 2 s after, if the pillager sees RED; the guard
//     reports it lead_ms before the earliest (the callers' 700 ms would hold the shield up for most of the cycle and
//     RED would never get to it), and holds while it may come
//   - charging seen to start again: it has just fired; the bolt is in the air for the distance / 3.15 blocks a tick
//   - loaded and waiting past 2 s with nothing fired (it is aiming at someone else, or lost sight): not guarded
//   - a pillager first seen not charging may have a bolt loaded: guarded as if its charge had just ended a second ago
// A pillager without a clear line to RED is never guarded against (it does not fire without sight). The returned
// archer is the pillager itself, so the callers turn the shield to it. Only the two nearest pillagers are watched.
import { opt } from '../index.js';
import { ARROW_INTERNALS as A } from '../../../library/skills.js';

const BOLT_SPEED = 3.15;      // blocks a tick (crossbow power)
const CHARGE_MS = 1250;       // 25 ticks
const DELAY_MIN = 1000, DELAY_MAX = 1950; // 20 + random(20) ticks with a loaded crossbow
const UNKNOWN_MS = 500;   // a pillager first seen not charging: guarded this long (it may be loaded)
const RAISE_AT = 700;     // the callers raise the shield at due <= 700 (meleeFight, doorFight; 600 in the flight)
const lead = () => Number(opt('tactics.arrow_guard.lead_ms') ?? 300);

function charging(e) {
    const m = e.metadata ?? [];
    return !!((m[8] ?? 0) & 1) || m[17] === true;
}

/** The pillager among the two nearest whose bolt is due soonest, as {archer, due}, or null. */
export function nextBolt(bot, range = 16, now = Date.now()) {
    const seen = bot._bolt_seen ?? (bot._bolt_seen = new Map());
    const me = bot.entity.position;
    const pillagers = Object.values(bot.entities)
        .filter(e => e.name === 'pillager' && e.isValid !== false && e.position.distanceTo(me) <= range)
        .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me)).slice(0, 2);
    let nearest = null;
    for (const e of pillagers) {
        let s = seen.get(e.id);
        const fresh = !s || now - s.at > 300; // not watched lately: what it is doing now is all there is to go on
        const c = charging(e);
        if (fresh) {
            // charging: a bolt is over a second off. not charging: it may hold a loaded bolt, so a short guard
            s = { charging: c, charge_start: c ? now : 0, from: c ? 0 : now, until: c ? 0 : now + UNKNOWN_MS, shot_at: 0, at: now };
        } else {
            if (c && !s.charging) { if (s.until) s.shot_at = now; s.charge_start = now; s.from = s.until = 0; } // a new charge: it has just fired
            if (!c && s.charging) { s.from = now + DELAY_MIN; s.until = now + DELAY_MAX; }                    // the charge done: loaded
            s.charging = c; s.at = now;
        }
        seen.set(e.id, s);
        const flight = e.position.distanceTo(me) / BOLT_SPEED * 50;
        let due = Infinity;
        if (now < s.shot_at + flight + 150) due = 0; // its bolt is in the air
        else if (!c && s.until && now <= s.until + flight + 150 && A.clearShot(bot, A.headPoint(e), true)) {
            // loaded: reported so that the callers' 700 ms raises the shield lead_ms before the earliest bolt lands
            due = Math.max(0, s.from + flight - lead() - now + RAISE_AT);
        }
        else if (c) due = Math.max(0, s.charge_start + CHARGE_MS + DELAY_MIN + flight - now) + RAISE_AT + 300;
        if (!nearest || due < nearest.due) nearest = { archer: e, due };
    }
    return nearest && Number.isFinite(nearest.due) ? nearest : null;
}

/** v2: v1's skeleton arrow, or a pillager's bolt if that is due sooner. */
export function nextArrow(bot, range = 16) {
    const arrow = A.nextArrow(bot, range);
    const bolt = nextBolt(bot, range);
    if (!bolt) return arrow;
    return !arrow || bolt.due < arrow.due ? bolt : arrow;
}

export const versions = {
    'tactics.arrow_guard': { v2: nextArrow },
};
