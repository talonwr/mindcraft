// (lab replay) recorder.js's recording in a process of its own on the real clock (no timescale.mjs): a run under a
// time scale drives it over stdin, one JSON line a command {n, cmd: start|title|stats|stop, arg}; it answers {n, ...}.
//   node recorder-child.mjs <work_dir> '{"viewer_port":3037,"browsers_dir":"...","tools_dir":"..."}'
import { createInterface } from 'readline';
import { PageRecorder } from './recorder.js';

const [work_dir, optsJson] = process.argv.slice(2);
const rec = new PageRecorder();
const reply = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const rl = createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on('line', (line) => {
    let m; try { m = JSON.parse(line); } catch { return; }
    chain = chain.then(async () => {
        try {
            if (m.cmd === 'start') { await rec.start(work_dir, JSON.parse(optsJson)); reply({ n: m.n, opened_at: rec.opened_at }); }
            else if (m.cmd === 'title') { await rec.title(m.arg); reply({ n: m.n }); }
            else if (m.cmd === 'stats') { await rec.stats(m.arg); reply({ n: m.n }); }
            else if (m.cmd === 'stop') { const raw = await rec.stop(); reply({ n: m.n, raw, lead_ms: rec.lead_ms }); setTimeout(() => process.exit(0), 200); }
        } catch (err) { reply({ n: m.n, error: err.message }); }
    });
});
rl.on('close', () => setTimeout(() => process.exit(0), 2000));
