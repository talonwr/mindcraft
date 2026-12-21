// (climb phase 2) Game clock for the arena: preloaded (NODE_OPTIONS=--import) into every node process of a fight
// when RED_TIME_SCALE=N (the most the server is asked to run: /tick rate 20*N, paced by bulk.js on MSPT).
//
// What is scaled: Date.now / new Date() / performance.now and setTimeout / setInterval, as seen by RED's code, the
// companion, the runner and mineflayer (its physics steps on performance.now, so it takes one 50 ms step per
// server tick). The clock's rate is not fixed: once a bot is attached (globalThis.__redClock.attach(bot), done by
// mcdata.js, companion.js, observer.js) it follows the server's world age from update_time packets (ticks per real
// second / 20), nudged so game time stays on the server's ticks; before that it runs at N.
//
// What is NOT scaled (phase 1's 2x failure: socket.io's heartbeat timers ran on the scaled clock and the agent
// lost its MindServer): any timer whose caller is socket.io / engine.io / ws (MindServer), minecraft-protocol
// (keepalive, timeouts) or node's net/http internals keeps the real clock. engine.io-client also compares
// Date.now() to its ping deadline; mindserver.js gives a long pingTimeout under a time scale for that.
const N = Number(process.env.RED_TIME_SCALE || 1);
if (N > 0 && N !== 1) {
    const realNow = Date.now.bind(Date), realPerf = performance.now.bind(performance);
    const st = globalThis.setTimeout, si = globalThis.setInterval;
    const NET = /node_modules[\\/](socket\.io|socket\.io-client|engine\.io|engine\.io-client|ws|minecraft-protocol|prismarine-auth)[\\/]|node:(net|http|_http|tls|dns)|mindserver/;
    const realCaller = () => {
        const lim = Error.stackTraceLimit; Error.stackTraceLimit = 6;
        const s = new Error().stack; Error.stackTraceLimit = lim;
        // frames 0..1 are Error + this wrapper; look at the callers just above
        const lines = s.split('\n').slice(3, 6).join('\n');
        return NET.test(lines);
    };
    // the clock: game ms = g0 + (real - r0) * rate
    let rate = N, r0 = realPerf(), g0 = 0;
    const game = () => g0 + (realPerf() - r0) * rate;
    const setRate = (x) => { g0 = game(); r0 = realPerf(); rate = x; };
    const r0start = realNow(); // Date starts at the process's real start and runs at the game rate from there
    const dateNow = () => r0start + game();
    const RealDate = Date;
    class ScaledDate extends RealDate {
        constructor(...a) { if (a.length === 0) super(dateNow()); else super(...a); }
        static now() { return Math.floor(dateNow()); }
    }
    globalThis.Date = ScaledDate;
    const p0 = realPerf();
    performance.now = () => p0 + game();
    globalThis.setTimeout = function (fn, ms = 0, ...a) {
        if (realCaller()) return st(fn, ms, ...a);
        return st(fn, Math.max(0, (Number(ms) || 0) / rate), ...a);
    };
    globalThis.setInterval = function (fn, ms = 0, ...a) {
        if (realCaller()) return si(fn, ms, ...a);
        return si(fn, Math.max(1, (Number(ms) || 0) / rate), ...a);
    };
    import('timers').then(t => { t.setTimeout = globalThis.setTimeout; t.setInterval = globalThis.setInterval; }).catch(() => {});
    import('timers/promises').then(t => {
        const sp = t.setTimeout;
        try { Object.defineProperty(t, 'setTimeout', { value: (ms, v, o) => sp((Number(ms) || 0) / rate, v, o) }); } catch (e) {}
    }).catch(() => {});

    // follow the server: update_time comes every 20 ticks with the world age
    let attached = false, last = null, base = null;
    const stats = { rate: N, samples: 0 };
    globalThis.__redClock = {
        scale: N, stats, game, get rate() { return rate; },
        // (phase 2b) the harness's own deadlines (joins, command timeouts, reset waits) stay on the real clock
        realNow, realSleep: (ms) => new Promise(r => st(r, ms)),
        attach(bot) {
            if (!bot?._client || attached) return; attached = true;
            bot._client.on('update_time', (p) => {
                const age = Number(p.age ?? p.worldAge ?? 0); const t = realPerf();
                if (!Number.isFinite(age)) return;
                if (base === null) base = { age, g: game() };
                if (last && t - last.t > 200 && age > last.age) {
                    const tps = (age - last.age) / ((t - last.t) / 1000);
                    const measured = Math.min(N * 1.5, Math.max(0.05, tps / 20));
                    // keep game time on the server's ticks: lean the rate toward the error, at most 20%
                    const err = (base.g + (age - base.age) * 50) - game();
                    const lean = Math.max(-0.2, Math.min(0.2, err / 2000));
                    setRate(Math.max(0.05, measured * (1 + lean)));
                    stats.rate = rate; stats.samples++;
                }
                last = { age, t };
            });
        },
    };
} else {
    globalThis.__redClock = { scale: 1, attach() {}, get rate() { return 1; },
        realNow: () => Date.now(), realSleep: (ms) => new Promise(r => setTimeout(r, ms)) };
}

// (climb phase 2) mineflayer 4.39 never sends client_tick_end (1.21.2+; PrismarineJS/mineflayer PR #4128, issue
// #4189): send one after every physics tick when RED_TICK_END=1. Kept off by default so the 1x reference stays as
// it was measured; validated with the speed checks.
globalThis.__redTickEnd = (bot) => {
    if (process.env.RED_TICK_END !== '1' || !bot) return;
    bot.once('login', () => {
        let ok = false;
        try { ok = bot.registry?.version?.['>=']?.('1.21.2'); } catch (e) {}
        if (!ok) return;
        bot.on('physicsTick', () => queueMicrotask(() => { try { bot._client.write('client_tick_end', {}); } catch (e) {} }));
    });
};
