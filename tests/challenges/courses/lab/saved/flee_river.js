import { field, plain } from './_field.js';

export default {
    about: 'Stay alive for 45 seconds, starting with empty hands in the middle of a river thirty wide and four deep with two drowned beside it. No command: the modes alone.',
    seen: 'RED on Talon\'s server, 2026-12-16 11:17 PM: fleeing two drowned in a river he went to and fro on its bed for 13 seconds with 13 health and drowned.',
    author: 'Red', date: '2026-12-16',
    before: 'base 8/8 alive with 18 damage a run: the drowning itself did not show here',
    tags: ['travel', 'water'],
    size: [40, 14, 31], start: [20, 4, 15], goal: { survive: 45 }, fatal: true, time: 'midnight', difficulty: 'normal',
    kit: [],
    timeout: 45, settle: 3,
    build(b) {
        field(b, 'flee_river', this.size, 4, [[20, 15]]);
        b.carve(5, 1, 0, 34, 9, 30);
        b.fill(5, 1, 0, 34, 4, 30, 'water');
        plain(b, 'drowned', 17, 1, 13, 24);
        plain(b, 'drowned', 23, 1, 17, 24);
    },
};
