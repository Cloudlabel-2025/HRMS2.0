// Short requests only. Hidden/offline tabs stop scheduling cloud work entirely.
// Completion-based scheduling also prevents overlapping slow requests.
export function startVisiblePoll(task, { intervalMs, immediate = true, document: doc = document, window: win = window, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let stopped = false, running = false, timer, last = -Infinity, failures = 0;
  const available = () => doc.visibilityState !== 'hidden' && win.navigator?.onLine !== false;
  const delay = () => Math.min(intervalMs * 2 ** failures, Math.max(intervalMs, 15 * 60000));
  const schedule = () => {
    clearTimer(timer);
    if (!stopped && available()) timer = setTimer(() => { void run(); }, Math.max(0, last + delay() - now()));
  };
  async function run(force = false) {
    if (stopped || running || !available()) return;
    if (!force && now() - last < delay()) { schedule(); return; }
    running = true; clearTimer(timer);
    try { await task(); failures = 0; }
    catch { failures = Math.min(failures + 1, 4); }
    finally { running = false; last = now(); schedule(); }
  }
  const wake = () => { clearTimer(timer); if (available()) void run(); };
  doc.addEventListener('visibilitychange', wake);
  win.addEventListener('focus', wake); win.addEventListener('online', wake); win.addEventListener('offline', wake);
  if (immediate) void run(); else { last = now(); schedule(); }
  return {
    refresh: () => run(true),
    stop() {
      stopped = true; clearTimer(timer);
      doc.removeEventListener('visibilitychange', wake);
      win.removeEventListener('focus', wake); win.removeEventListener('online', wake); win.removeEventListener('offline', wake);
    },
  };
}
