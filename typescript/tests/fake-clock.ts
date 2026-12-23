// ── run() wait contract ──────────────────────────────────────────────────────
// Mirrors the Python suite. `timeout` is a SERVER-side kill bound; omitting it
// means the run is unbounded, so this client must not impose a deadline of its
// own. What still ends an unbounded wait is the SERVICE going unreachable.
//
// These drive real polling loops, so they run on a virtual clock: whenever the
// code waits, Date.now() jumps to the next timer still set. Without it,
// asserting "still waiting after 3600s" would take an hour.
export async function withFakeClock<T>(fn: () => Promise<T>): Promise<T> {
  const { setTimeout, clearTimeout } = globalThis;
  const realNow = Date.now;
  let now = realNow();
  let lastId = 0;
  const timers = new Map<number, { at: number; fire: () => void }>();
  Object.assign(globalThis, {
    setTimeout: (fire: () => void, ms = 0) => {
      timers.set(++lastId, { at: now + ms, fire });
      return lastId;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  Date.now = () => now;
  let running = true;
  const tick = () => {
    const [next] = [...timers].sort(([, a], [, b]) => a.at - b.at);
    if (next) {
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fire();
    }
    if (running) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    return await fn();
  } finally {
    running = false;
    Object.assign(globalThis, { setTimeout, clearTimeout });
    Date.now = realNow;
  }
}
