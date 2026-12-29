import { ask } from './api.mjs';
import { $, button, complain, el, icon, setText } from './dom.mjs';
import { ACTIONS, TALK, forHelper, heldBy, isSame, partsOf, pressed, problemWith, writes } from './shared/shortcuts.mjs';

/** The category "Shortcuts" of the settings. In the desktop app, Windows tells when keys are pressed, see desktop/shortcuts.mjs. In a browser, only this page can hear them. */

const WHAT = {
  [TALK]: ['Push to talk', 'The others only hear you while you hold this key. Without one, your microphone opens when you speak.'],
  mute: ['Mute or unmute', 'You hear a short sound, so you know without looking.'],
  deafen: ['Deafen or undeafen', 'While you’re deafened, you don’t hear the others, and you’re muted too. The sound of a shared screen stays on, unless you change that under “Voice”.'],
  share: ['Share or stop sharing your screen', 'Opens the window where you choose what to share. If you’re sharing already, it stops at once.'],
  leave: ['Leave the voice channel', 'Hangs up in a private call, too. You hear the same sound as always.'],
  open: ['Open CaelisLux', 'Works all the time, also without a voice channel. If CaelisLux is in front, it goes back to the taskbar.'],
};
const HELP = 'Press the keys, such as Ctrl + Shift + M or F8. If nothing happens, another program has them. Esc cancels.';
const HELP_TALK = 'Press one key, such as V, or a button at the side of your mouse. Esc cancels.';
const WHY = {
  held: 'This key doesn’t work. Take another one.',
  key: 'This key doesn’t work. Take a letter, a digit, the number pad or F1 to F24.',
  alone: 'You type with this key. Add Ctrl or Alt, or take one from F1 to F24.',
  taken: 'Other programs need these keys, for copying or closing a window for example. Add Shift, or take others.',
  letter: 'Keys with AltGr don’t work. Take others.',
};
const ALSO = 'Other programs still get these keys, so typing them there counts too. While you write in CaelisLux, it doesn’t.';
const TAKEN = 'Another program uses these keys at the moment.';
const TEXT = 'textarea, [contenteditable], input:not([type="checkbox"], [type="radio"], [type="range"])';
const isWriting = () => document.hasFocus() && Boolean(document.activeElement?.matches(TEXT));
const isModifier = (key) => ['Control', 'Alt', 'Shift', 'AltGraph'].includes(key);
export const textOf = (keys) => partsOf(keys).join(' + ');

/**
 * `app.shortcuts` are the ones that are set, and `use(action)` does something, or says false when it makes no sense now.
 * `talk(on)`: the key for push to talk is down, or not any more. `isTalking()`: you're in a voice channel. `onChange()` draws
 * where the keys are shown.
 */
export function createShortcuts({ app, use, talk, isTalking, onChange }) {
  const inApp = document.body.classList.contains('desktop-app');
  const rows = new Map(); // action -> { choose, remove, note }
  let recording = null; // the action that gets new keys
  let taken = []; // actions whose keys another program has
  let fresh = null; // the action that got new keys just now
  let chosen = null; // the key that was just chosen for push to talk, as long as it's still down

  const caps = (parts) => parts.map((part) => el('kbd', '', part));
  function paint(action, note = null) {
    const row = rows.get(action);
    const keys = app.shortcuts[action];
    const active = recording === action;
    const more = active ? (action === TALK ? HELP_TALK : HELP) : taken.includes(action) ? TAKEN : inApp && fresh === action && action !== TALK && keys && forHelper(action, keys) ? ALSO : '';
    row.choose.classList.toggle('recording', active);
    if (active) row.choose.replaceChildren(action === TALK ? 'Press a key…' : 'Press the keys…');
    else row.choose.replaceChildren(...keys ? caps(partsOf(keys)) : ['Not set']);
    row.choose.ariaLabel = active ? `${WHAT[action][0]}: press ${action === TALK ? 'a key' : 'the keys'}` : `${WHAT[action][0]}: ${keys ? textOf(keys) : 'not set'}. Change`;
    row.remove.hidden = !keys || active;
    row.note.hidden = !(note ?? more);
    setText(row.note, note ?? more);
  }
  const render = () => { for (const action of rows.keys()) if (action !== recording) paint(action); };

  async function set(action, keys) {
    if (action === TALK) talk(false); // the key from before may still be down, and nobody would see it go up
    try {
      app.shortcuts = (await ask('shortcuts/set', { action, keys })).shortcuts;
      taken = taken.filter((one) => one !== action);
      fresh = action;
      paint(action);
      onChange();
    } catch (error) { paint(action, error.message); }
  }
  /** Ends it without new keys. */
  async function cancel(note = null) {
    const action = recording;
    if (!action) return;
    recording = null;
    paint(action, note);
    await ask('shortcuts/record', { on: false }).catch(() => {});
  }
  async function record(action) {
    if (recording === action) return void cancel();
    await cancel();
    const last = fresh;
    fresh = null;
    if (last) paint(last);
    recording = action;
    paint(action);
    try { await ask('shortcuts/record', { on: true }); } catch (error) { complain(error); void cancel(); }
  }
  /** For push to talk, it's one key and counts at once. It can also be Shift, or a button of the mouse. */
  async function hearHeld(event) {
    const key = heldBy(event);
    if (event.type.startsWith('mouse') && !key) return; // a usual click
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || event.type.endsWith('up')) return;
    if (event.key === 'Escape') return void cancel();
    const why = key === null ? WHY.held : usedFor(TALK, key);
    if (why) return void paint(TALK, why);
    chosen = key;
    await cancel();
    await set(TALK, key);
  }
  const usedFor = (action, keys) => {
    const other = [TALK, ...ACTIONS].find((one) => one !== action && keys && isSame(app.shortcuts[one], keys));
    return other && `You use ${keys.includes('+') ? 'these keys' : 'this key'} for “${WHAT[other][0]}” already.`;
  };
  async function hear(event) {
    if (chosen && isSame(heldBy(event), chosen)) {
      // It's still held, or let go now. That isn't a click on what is in front.
      const up = event.type.endsWith('up');
      if (up || !event.repeat) chosen = null;
      if (up || event.repeat) { event.preventDefault(); event.stopPropagation(); return; }
    }
    if (!recording) return;
    if (recording === TALK) return void hearHeld(event);
    if (event.type.startsWith('mouse')) return;
    event.preventDefault();
    event.stopPropagation(); // nothing else happens with these keys now
    if (event.repeat) return;
    const action = recording;
    const { held, keys } = pressed(event);
    const { choose } = rows.get(action);
    if (event.type === 'keyup' || isModifier(event.key)) return void choose.replaceChildren(...held.length ? [...caps(held), '…'] : ['Press the keys…']);
    if (event.key === 'Escape' && !held.length) return void cancel();
    const why = keys && event.getModifierState('AltGraph') ? WHY.letter : keys === null && action !== 'open' ? WHY.held : WHY[problemWith(keys, action)] ?? usedFor(action, keys);
    if (why) return void paint(action, why);
    await cancel();
    await set(action, keys);
  }

  for (const action of [TALK, ...ACTIONS]) {
    if (action === 'open' && !inApp) continue;
    const [name, more] = WHAT[action];
    const choose = button('button button-secondary shortcut-keys', '', () => record(action));
    choose.id = `shortcut-${action}`;
    choose.addEventListener('blur', () => { if (recording === action) void cancel(); });
    const remove = button('icon-button', '', () => { void set(action, null); choose.focus(); });
    remove.append(icon('close'));
    remove.ariaLabel = remove.title = `Remove the shortcut for “${name}”`;
    const note = el('p', 'field-help shortcut-note');
    note.setAttribute('role', 'status');
    rows.set(action, { choose, remove, note });
    $('shortcut-list').append(el('div', 'setting', el('div', 'setting-row', el('div', 'setting-copy', el('span', 'setting-name', name), el('p', 'setting-summary', more), note), el('div', 'shortcut-side', remove, choose))));
  }
  setText($('shortcuts-about'), inApp ? 'They also work in a game or another program while you’re in a voice channel. The rest of the time, other programs have these keys.' : 'In a browser, they only work in this tab while you’re in a voice channel. In the CaelisLux app, they also work in games.');
  const kinds = ['keydown', 'keyup', 'mousedown', 'mouseup'];
  for (const kind of kinds) window.addEventListener(kind, hear, true);

  /** Whoever writes a message isn't talking with these letters. */
  const hold = (on) => { if (!on || !(writes(app.shortcuts[TALK]) && isWriting())) talk(on); };
  for (const kind of kinds) window.addEventListener(kind, (event) => {
    const key = app.shortcuts[TALK];
    if (!key || !isSame(heldBy(event), key)) return;
    const on = kind.endsWith('down');
    if (!inApp && (!on || (isTalking() && !recording && !event.repeat))) hold(on);
    // The key doesn't scroll or click something at the same time.
    if (isTalking() && !isWriting() && !(writes(key) && (event.ctrlKey || event.altKey || event.metaKey))) event.preventDefault();
  }, true);
  if (!inApp) window.addEventListener('blur', () => hold(false));

  if (inApp) $('tab-shortcuts').addEventListener('click', async () => {
    try { ({ taken } = await ask('shortcuts/check')); } catch { return; }
    render();
  });
  else document.addEventListener('keydown', (event) => {
    if (event.repeat || recording || event.getModifierState('AltGraph')) return;
    const { keys } = pressed(event);
    const action = keys && ACTIONS.find((one) => isSame(app.shortcuts[one], keys));
    if (action && !(writes(keys) && isWriting()) && use(action) !== false) event.preventDefault();
  });

  return {
    render,
    /** Someone pressed the keys for it, maybe in another program. */
    use(action) { if (!(writes(app.shortcuts[action]) && isWriting())) use(action); },
    /** The local part tells about the key for push to talk, see app/lib/hold.mjs. */
    hold({ on, lost }) {
      hold(on);
      if (lost) complain(app.shortcuts[TALK] ? 'Push to talk stopped working, so the others don’t hear you now. Choose the key again in the settings under “Shortcuts”.' : 'Some of your shortcuts stopped working. Choose them again in the settings under “Shortcuts”.');
    },
    /** Another program has taken some keys, just when they should begin to count. */
    lost({ shortcuts }) { complain(`Another program uses ${shortcuts.map(textOf).join(' and ')} at the moment, so ${shortcuts.length === 1 ? 'this shortcut doesn’t' : 'these shortcuts don’t'} work.`); },
  };
}
