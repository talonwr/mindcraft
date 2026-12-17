import night from './run_night.js';

// the same walk as run_night with empty hands: what RED has after a death, on his way back
export default {
    ...night,
    about: 'run_night with nothing in the hands and nothing to eat: the walk back after a death.',
    before: 'base 7/20 arrived, dead in 12, 80 to 120 s a run',
    kit: [],
};
