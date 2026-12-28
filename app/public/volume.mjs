import { ask } from './api.mjs';
import { button, complain, el, icon, paintRange, setText } from './dom.mjs';

/** How loud you hear someone in voice channels, in percent. 100 is as loud as they are. */

const MOST = 200;
const LOUDER = 400; // only for those who allow it in the settings
let count = 0;

/** What counts now. Without the setting, someone who was louder before is at 200% until it's on again. */
export const volumeOf = (server, member, louder) => Math.min(server.volumes[member] ?? 100, louder ? LOUDER : MOST);

/**
 * A slider for the right-click menu and for a profile: { node, show(server, member) }. `isLouder()` tells whether the setting is
 * on. `hear(server, member, volume)` makes it so at once. At the end of the slider, a hint pops up beside it, and its button
 * leads to the setting: `openSetting()`.
 */
export function createVolume({ isLouder, hear, openSetting }) {
  const range = Object.assign(el('input'), { type: 'range', id: `volume-${++count}`, min: 0 });
  const value = el('output', 'range-value');
  const hint = el('div', 'volume-hint', el('strong', '', 'Still too quiet?'), el('p', '', `In the settings, you can allow up to ${LOUDER}%.`), button('button button-secondary', 'Open settings', openSetting));
  hint.popover = 'manual';
  hint.setAttribute('role', 'status');
  const node = el('div', 'volume', icon('voice'), Object.assign(el('label', '', 'Volume'), { htmlFor: range.id }), range, value, hint);
  let shown = null; // { server, member }, the server as it was
  let saving = null; // a moment after the last movement

  function paint(volume) {
    paintRange(range, volume);
    setText(value, `${volume}%`);
  }
  const isHinting = () => hint.matches(':popover-open');
  /** Beside the menu or the window, wherever there's room for it. Otherwise above it. */
  function place() {
    const [box, line, gap] = [(node.closest('#menu, .settings-card') ?? node).getBoundingClientRect(), node.getBoundingClientRect(), 10];
    const [width, height] = [hint.offsetWidth, hint.offsetHeight];
    const left = box.right + gap + width <= innerWidth - gap ? box.right + gap : box.left - gap - width;
    const beside = left >= gap;
    hint.style.left = `${beside ? left : Math.max(gap, Math.min(line.left, innerWidth - gap - width))}px`;
    hint.style.top = `${beside ? Math.max(gap, Math.min(line.top, innerHeight - gap - height)) : Math.max(gap, line.top - gap - height)}px`;
  }
  function renderHint() {
    const wanted = !isLouder() && Number(range.value) === MOST;
    if (wanted === isHinting()) return;
    hint.togglePopover(wanted);
    if (wanted) place();
  }

  range.addEventListener('input', () => {
    const { server, member } = shown;
    const volume = Number(range.value);
    hear(server, member, volume);
    paint(volume);
    renderHint();
    clearTimeout(saving);
    saving = setTimeout(() => ask('voice/volume', { server: server.id, member, volume }).catch(complain), 250);
  });
  range.addEventListener('click', renderHint); // it may have been at the end already

  return {
    node,
    show(server, member) {
      const same = shown?.server.id === server.id && shown.member === member;
      shown = { server, member };
      range.max = isLouder() ? LOUDER : MOST;
      range.step = isLouder() ? 10 : 5; // so 100% is as easy to find on the longer one
      if (!same || document.activeElement !== range) paint(volumeOf(server, member, isLouder()));
      if (!same && isHinting()) hint.hidePopover();
    },
    /** Before it's shown again. */
    forget() {
      shown = null;
      if (isHinting()) hint.hidePopover();
    },
  };
}
