import { mob, range } from '../../../lib/parts.js';
import { field, plain } from './_field.js';

const LINE = 15;
export default {
    about: 'Get to the far side of a river fourteen wide and four deep that lies across the way, with three drowned in it and zombies on both banks. There is dry ground across it twelve blocks to one side.',
    seen: 'RED on Talon\'s server, 2026-12-16 11:04 to 11:18 PM: a 650 block walk at night broken off ten times to fight, three deaths (shot twice, drowned among drowned).',
    author: 'Red', date: '2026-12-16',
    before: 'base 6/6 in 15 s: it does not fail here, kept as a check that the river is still crossed',
    tags: ['travel', 'water'],
    size: [80, 14, 31], start: [3, 5, LINE], goal: { reach: [75, 5, LINE], radius: 3 }, fatal: true, time: 'midnight', difficulty: 'normal',
    kit: [['iron_sword', 1], ['cooked_beef', 8]],
    timeout: 150, settle: 3,
    build(b) {
        field(b, 'run_river', this.size, 4, [[3, LINE], [75, LINE]]);
        b.carve(33, 1, 0, 46, 8, 30);              // the river bed, and nothing growing over it
        b.fill(33, 1, 0, 46, 4, 30, 'water');
        b.fill(33, 1, 2, 46, 3, 4, 'stone'); b.fill(33, 4, 2, 46, 4, 4, 'grass_block'); // the dry way across
        for (const z of [11, 16, 21]) plain(b, 'drowned', 39 + (z % 3), 1, z, 24);
        for (const [x, z] of [[26, 12], [28, 19], [52, 13], [55, 18]]) { b.carve(x, 5, z, x, 6, z); mob(b, 'zombie', x, 5, z, range(20)); }
    },
};
