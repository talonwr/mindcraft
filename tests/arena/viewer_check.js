#!/usr/bin/env node
// Checks the camera: builds the arena, puts one of each mob there (frozen), and saves a screenshot of what the
// recorder would see to <results>/viewer_check.png. Needs the arena server running; RED need not be.
//   node tests/arena/viewer_check.js [mob,mob,...]
import { createRequire } from 'module';
import path from 'path';
import { mkdirSync } from 'fs';
import { Rcon } from '../challenges/lib/rcon.js';
import { CONFIG, ARENA } from './config.js';
import { Observer } from './observer.js';
import { SIZE } from './recorder.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const mobs = (process.argv[2] ?? 'zombie,skeleton,creeper,iron_golem,enderman,pillager,blaze,drowned').split(',');
const rcon = new Rcon(CONFIG.host, CONFIG.rcon_port, CONFIG.rcon_password);
await rcon.connect();
const Y = ARENA.y;
await rcon.run('time set midnight');
await rcon.run(`fill -21 ${Y - 1} -21 21 ${Y - 1} 21 polished_andesite`);
for (const [i, type] of mobs.entries())
    await rcon.run(`summon ${type} ${-7 + i * 2} ${Y} 3 {NoAI:1b,Tags:["arena_check"]}`);
const observer = new Observer();
await observer.start();
await rcon.run(`gamemode spectator ${CONFIG.cam_name}`);
await rcon.run(`tp ${CONFIG.cam_name} 0 ${Y + 22} 0`);
await sleep(2000);
await observer.startViewer();
process.env.PLAYWRIGHT_BROWSERS_PATH = CONFIG.browsers_dir;
const { chromium } = createRequire(path.join(CONFIG.tools_dir, 'package.json'))('playwright-core');
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--ignore-gpu-blocklist', '--enable-webgl'] });
const page = await browser.newPage({ viewport: SIZE });
page.on('console', (m) => console.log('page:', m.type(), m.text().substring(0, 300)));
page.on('pageerror', (e) => console.log('pageerror:', e.message));
page.on('worker', (w) => console.log('worker:', w.url()));
await page.goto(`http://127.0.0.1:${CONFIG.viewer_port}/`);
const t0 = Date.now();
const timer = setInterval(() => observer.moveCamera({ x: 0.5, y: Y + 1, z: 3 }, 0), 66);
await sleep(8000);
mkdirSync(CONFIG.results_dir, { recursive: true });
const file = path.join(CONFIG.results_dir, 'viewer_check.png');
await page.screenshot({ path: file });
console.log(`saved ${file} (${Date.now() - t0} ms)`);
clearInterval(timer);
await browser.close();
await rcon.run('kill @e[tag=arena_check]');
await observer.stop();
rcon.close();
process.exit(0);
