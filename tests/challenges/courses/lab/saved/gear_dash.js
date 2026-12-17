import { mob, LURKER } from '../../../lib/parts.js';
import { field, drop } from './_field.js';

const LINE = 12, PILE = [44, 3, 12];
export default {
    about: 'With empty hands, get the sword back from where it lies 40 blocks off among two zombies, a skeleton and a creeper, and stay alive.',
    seen: 'RED on Talon\'s server, 2026-12-16 11:04 to 11:18 PM: a 650 block walk at night broken off ten times to fight, three deaths (shot twice, drowned among drowned).',
    author: 'Red', date: '2026-12-16',
    before: 'base 6/6 but 46 s and 8 damage: it backs off from the pile again and again before it gets it',
    tags: ['travel'],
    size: [60, 12, 25], start: [3, 3, LINE], fatal: true, time: 'midnight', difficulty: 'normal',
    goal: { item: 'iron_sword', count: 1, command: (cell) => ({ name: 'goTo', params: { target: { block_loc: cell.abs(PILE) }, closeness: 1 } }) },
    kit: [],
    modes: { item_collecting: true },
    timeout: 120,
    build(b) {
        field(b, 'gear_dash', this.size, 2, [[3, LINE], [PILE[0], PILE[2]]]);
        b.carve(PILE[0] - 1, 3, PILE[2] - 1, PILE[0] + 1, 4, PILE[2] + 1);
        drop(b, 'iron_sword', 1, PILE[0], 3, PILE[2]);
        drop(b, 'iron_pickaxe', 1, PILE[0], 3, PILE[2]);
        drop(b, 'cooked_beef', 6, PILE[0], 3, PILE[2]);
        for (const [x, z] of [[41, 10], [47, 14]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'zombie', x, 3, z, LURKER + ',CanPickUpLoot:0b'); } // a zombie that takes the sword is another problem
        b.carve(50, 3, 7, 50, 4, 7); mob(b, 'skeleton', 50, 3, 7);
        b.carve(40, 3, 16, 40, 4, 16); mob(b, 'creeper', 40, 3, 16);
    },
};
