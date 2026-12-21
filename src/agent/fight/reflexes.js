// Reflexes: retreat / eat / flee health, crit-jump timing, sprint-in distance, shield block. The numbers come from
// the batch settings (settings.js: reflexes.*). Code: library/skills.js (meleeFight, critJump, shieldBlock,
// shouldEatToHeal, RETREAT_HEALTH), ../combat.js (retreat), ../modes.js (self_preservation flee), ../reflexes.js
// (facing, projectile dodge).
export { RETREAT_HEALTH, shouldEatToHeal, eatToHeal, defendSelf } from '../library/skills.js';
export { S } from './settings.js';
