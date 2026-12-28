/**
 * Tells trouble that lasts from a short break. `start()` whenever it goes wrong, also several times, `stop()` when it
 * works again. After `ms` without a stop, `on` becomes true and `tell` is called once.
 *
 * Only time counts in which the computer was awake: after a night in standby, everything gets a new chance to connect
 * before anyone is warned.
 */
export function createLasting(ms, tell) {
  let timer = null;
  let on = false;
  function wait() {
    const due = Date.now() + ms;
    timer = setTimeout(() => {
      if (Date.now() - due > Math.max(ms / 10, 1000)) return wait();
      timer = null;
      on = true;
      tell();
    }, ms);
    timer.unref?.();
  }
  return {
    get on() { return on; },
    start() { if (!on && !timer) wait(); },
    stop() {
      clearTimeout(timer);
      timer = null;
      on = false;
    },
  };
}
