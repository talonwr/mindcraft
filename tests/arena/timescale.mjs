// (r4) Scaled clock for the arena: preloaded (NODE_OPTIONS=--import) into every node process of a fight when
// RED_TIME_SCALE=N, with the server at /tick rate 20*N. Date.now, new Date(), performance.now run N times as fast
// from the moment the process starts; setTimeout / setInterval / setImmediate-free waits are N times shorter. So
// mineflayer's 50 ms physics step runs every 50/N ms real, as one server tick does, and every cooldown and wait
// in the bot's code is measured in game time.
const N = Number(process.env.RED_TIME_SCALE || 1);
if (N > 0 && N !== 1) {
    const realNow = Date.now.bind(Date), realPerf = performance.now.bind(performance);
    const d0 = Number(process.env.RED_TIME_EPOCH) || realNow(), p0 = realPerf(); // one epoch for every process of a run, so their clocks agree
    const RealDate = Date;
    const scaledNow = () => d0 + (realNow() - d0) * N;
    class ScaledDate extends RealDate {
        constructor(...a) { if (a.length === 0) super(scaledNow()); else super(...a); }
        static now() { return Math.floor(scaledNow()); }
    }
    globalThis.Date = ScaledDate;
    performance.now = () => p0 + (realPerf() - p0) * N;
    const st = globalThis.setTimeout, si = globalThis.setInterval;
    globalThis.setTimeout = (fn, ms = 0, ...a) => st(fn, Math.max(0, (Number(ms) || 0) / N), ...a);
    globalThis.setInterval = (fn, ms = 0, ...a) => si(fn, Math.max(1, (Number(ms) || 0) / N), ...a);
    import('timers').then(t => { t.setTimeout = globalThis.setTimeout; t.setInterval = globalThis.setInterval; }).catch(() => {});
    import('timers/promises').then(t => {
        const sp = t.setTimeout;
        try { Object.defineProperty(t, 'setTimeout', { value: (ms, v, o) => sp((Number(ms) || 0) / N, v, o) }); } catch (e) {}
    }).catch(() => {});
}
