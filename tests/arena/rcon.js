#!/usr/bin/env node
// One console command on the arena server: node tests/arena/rcon.js "time set midnight"
import { Rcon } from '../challenges/lib/rcon.js';
import { CONFIG } from './config.js';

const rcon = new Rcon(CONFIG.host, CONFIG.rcon_port, CONFIG.rcon_password);
await rcon.connect();
console.log(await rcon.run(process.argv.slice(2).join(' ')));
rcon.close();
