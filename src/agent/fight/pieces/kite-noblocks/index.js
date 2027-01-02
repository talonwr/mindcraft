// (lab) kite v2 (Designer, 2027-01-02; tests/arena/options/kite-noblocks.json): the same kite, only when RED has no
// blocks he can use. With blocks plan() returns null before anything else, and the box, the wall and the pillar get the
// round as if tactics.kite.on were false.
//
// Why: in archers-bow the kite wins fights without blocks and loses those with them (loop-2527 against loop-2426,
// medium under way: +0.07 and -0.14). It is asked before the pillbox, so RED ran from a ring of skeletons with 64
// cobblestone in his pack and was shot, where the box kills through its walls.
//
// What counts as blocks he can use (usable), whatever the switches of those tactics say:
//   - BOX_BLOCKS or more of the kinds the pillbox and the wall build with: a cell on flat ground takes that many
//   - fewer, but enough for the pillar (dirt and cobblestone, tactics.pillar_up.min_blocks), while everything about is
//     what the pillar answers: walkers, nothing that shoots, climbs or blows up
// So a few blocks of dirt off a creeper's crater do not end the kite in front of archers: nothing could be built of them.
//
// Out of blocks in mid-fight: in his cell or up on his pillar he stays and fights from there (settled);
// once he is out of it the next round may kite, by v1's own triggers. Blocks picked up in mid-run end the run.
//
// Nothing here runs with tactics.kite.version "v1" (the default) or tactics.kite.on false.
import Vec3 from 'vec3';
import * as skills from '../../../library/skills.js';
import { plan as kite } from '../kite/index.js';

const BLOCK_ITEMS = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|deepslate|netherrack|andesite|diorite|granite|tuff|blackstone|end_stone|sandstone|mud_bricks|bricks|stone_bricks|[a-z_]+_planks)$/; // pillbox's list; it holds all of skills.js SHELTER_BLOCKS
const PILLAR_ITEMS = /^(dirt|cobblestone)$/; // what the pathfinder builds up with
const BOX_BLOCKS = 10;    // pillbox layout() on flat ground: four sides two high, one for the roof to rest on, the roof
const WATCHED = 32;       // the kite's own range for what sets it off
const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

const count = (bot, kinds) => bot.inventory.items().filter(i => kinds.test(i.name)).reduce((s, i) => s + i.count, 0);

/** RED has blocks that the box, the wall or the pillar could fight this fight with. */
export function usable(bot, opt) {
    if (count(bot, BLOCK_ITEMS) >= BOX_BLOCKS) return true;
    if (count(bot, PILLAR_ITEMS) < opt('tactics.pillar_up.min_blocks')) return false;
    const { near, other } = skills.packThreat(bot, WATCHED);
    return near.length > 0 && !other;
}

/** RED stands in what he built: walls on four sides (the roof may be off, one window open), or the top of his pillar. */
export function settled(bot) {
    const cell = bot.entity.position.offset(0, 0.01, 0).floored();
    const solid = (p) => bot.blockAt(p)?.boundingBox === 'block';
    return SIDES.flatMap(s => [cell.plus(s), cell.plus(s).offset(0, 1, 0)]).filter(solid).length >= 7 || skills.shouldTower(bot);
}

/** The bot as the kite sees it: the same one, but `stop()` ends the run as an interrupt would. */
export function stoppable(bot, stop) {
    return new Proxy(bot, {
        get: (b, k) => (k === 'interrupt_code' ? b.interrupt_code || stop() : b[k]),
        set: (b, k, v) => { b[k] = v; return true; },
    });
}

export async function plan(agent, ctx) {
    const { bot, opt } = ctx;
    if (!opt('tactics.kite.on') || !bot.entity || usable(bot, opt) || settled(bot)) return null;
    let picked_up = false;
    const p = await kite(agent, { ...ctx, bot: stoppable(bot, () => (picked_up ||= usable(bot, opt))) });
    return p && { ...p, run: async () => {
        console.log('(lab) kite v2: no blocks to use, running');
        await p.run();
        if (picked_up) console.log('(lab) kite v2: blocks picked up, no more running');
    } };
}

export const versions = { 'tactics.kite': { v2: plan } };
