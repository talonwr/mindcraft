// Target choice: which enemy RED fights next. Method and weights come from the batch settings (settings.js:
// target.method, target.weights). The code itself still lives in library/skills.js (targetPicker, targetScore,
// scoredTarget); this is the one place the rest of the fight code and the climb's tools reach it through.
export { targetPicker, targetScore, scoredTarget } from '../library/skills.js';
export { S } from './settings.js';
