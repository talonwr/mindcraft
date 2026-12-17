import { mob } from '../../../lib/parts.js';
import { field } from './_field.js';

const LINE = 15;
export default {
    about: 'Cross 92 blocks of open country at night past six skeletons standing to both sides of the way, with a sword, no shield and no armor.',
    seen: 'RED on Talon\'s server, 2026-12-16: shot by skeletons on walks at 11:12 and 11:13 PM, and 51 such deaths in the server log.',
    author: 'Red', date: '2026-12-16',
    before: 'base 14/14 in 16 to 18 s with 4 to 7 damage: it does not fail here, kept as a check that arrows are still run through',
    tags: ['travel'],
    size: [100, 12, 31], start: [3, 3, LINE], goal: { reach: [95, 3, LINE], radius: 3 }, fatal: true, time: 'midnight', difficulty: 'normal',
    kit: [['iron_sword', 1], ['cooked_beef', 8]],
    timeout: 150,
    build(b) {
        field(b, 'run_archers', this.size, 2, [[3, LINE], [95, LINE]]);
        for (const [x, z] of [[22, 8], [34, 22], [48, 9], [58, 21], [72, 10], [84, 20]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'skeleton', x, 3, z); }
    },
};
