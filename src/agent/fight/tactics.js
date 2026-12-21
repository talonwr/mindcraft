// Tactic switches, each with its trigger thresholds (settings.js: tactics.*): pillar_up (towerFight), wall_in
// (doorFight, archers on more sides than a shield covers), corner_run (shieldCorner), istack, use_bow (shootFlyers).
// Code: library/skills.js and ../combat.js (the branch that picks one).
export { shouldTower, towerFight, archersAround, shieldCorner, shootFlyers } from '../library/skills.js';
export { S } from './settings.js';
