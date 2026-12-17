import { mob, range } from '../../../lib/parts.js';
import { field } from './_field.js';

const LINE = 15;
export default {
    about: 'Cross 92 blocks of open country at night with a sword and no armor: five creepers, six zombies, three skeletons and two spiders stand along the way. Getting there is the goal, not the fight.',
    seen: 'RED on Talon\'s server, 2026-12-16 11:04 to 11:18 PM: a 650 block walk at night broken off ten times to fight, three deaths (shot twice, drowned among drowned).',
    author: 'Red', date: '2026-12-16',
    before: 'base 13/20 arrived, dead in 7, 37 to 66 s and 25 to 36 damage a run (three runs of 6 to 8, 2026-12-16)',
    tags: ['travel'],
    size: [100, 12, 31], start: [3, 3, LINE], goal: { reach: [95, 3, LINE], radius: 3 }, fatal: true, time: 'midnight', difficulty: 'normal',
    kit: [['iron_sword', 1], ['cooked_beef', 8]],
    timeout: 150,
    build(b) {
        field(b, 'run_night', this.size, 2, [[3, LINE], [95, LINE]]);
        for (const [x, z] of [[20, 15], [38, 11], [52, 17], [70, 15], [84, 12]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'creeper', x, 3, z); }
        for (const [x, z] of [[28, 18], [45, 14], [60, 12], [63, 19], [78, 16], [90, 18]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'zombie', x, 3, z, range(24)); }
        for (const [x, z] of [[33, 6], [57, 25], [80, 7]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'skeleton', x, 3, z); }
        for (const [x, z] of [[48, 22], [73, 10]]) { b.carve(x, 3, z, x + 1, 4, z + 1); mob(b, 'spider', x, 3, z); }
    },
};
