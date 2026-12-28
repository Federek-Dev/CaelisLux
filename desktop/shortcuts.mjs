/**
 * Shortcuts that work while another program is in front. Windows does this: it's told which keys count, and tells CaelisLux
 * when exactly these are pressed. Nothing here sees any other key. While they count, other programs don't get them.
 */

/** How Electron writes them. */
const forElectron = (keys) => keys.replace(/Num(?=\d)/, 'num').replace('ScrollLock', 'Scrolllock');

const [REPEAT, LONGEST, SURE] = [150, 1100, 120]; // ms
/**
 * Windows tells it again and again as long as a key is held, after a while that you can set there. That's one press only.
 * So a second one soon after the first has to wait a moment, to see whether more of them follow at once. The same goes for
 * the first one right after they begin to count, because you may still hold the keys that you've just chosen.
 */
export function createPress(act, { now = () => performance.now() } = {}) {
  let last = now();
  let timer = null;
  return () => {
    const gap = now() - last;
    last = now();
    clearTimeout(timer);
    if (gap > LONGEST) act();
    else if (gap > REPEAT) timer = setTimeout(act, SURE);
  };
}

/**
 * `globalShortcut` is Electron's. `press(action)` tells that keys were pressed, and `lost(actions)` that another program has
 * taken some of them, when they should begin to count.
 */
export function createShortcuts(globalShortcut, { press, lost }) {
  let shortcuts = {};
  let talking = false;
  let recording = false;
  const active = new Set();

  function register(keys, act) {
    try { return globalShortcut.register(forElectron(keys), act); } catch { return false; }
  }
  /** Gives the actions whose keys belong to another program. */
  function apply() {
    for (const keys of active) globalShortcut.unregister(forElectron(keys));
    active.clear();
    if (recording) return [];
    return Object.entries(shortcuts).filter(([action, keys]) => {
      if (!register(keys, createPress(() => press(action)))) return true;
      if (talking || action === 'open') active.add(keys);
      else globalShortcut.unregister(forElectron(keys)); // that was only to see whether it works
      return false;
    }).map(([action]) => action);
  }
  return {
    set(news) {
      shortcuts = news;
      return apply();
    },
    /** Most of them count only in a voice channel, so other programs have their keys for the rest of the time. */
    setTalking(on) {
      if (on === talking) return;
      talking = on;
      const missing = apply();
      if (on && missing.length) lost(missing);
    },
    /** While you choose new keys, the page has to get all of them. */
    setRecording(on) {
      recording = on;
      apply();
    },
    close() {
      shortcuts = {};
      apply();
    },
  };
}
