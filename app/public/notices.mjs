import { $, badge, button, el, icon, say, setText, sync } from './dom.mjs';

/**
 * Notifications in the top right corner, for what needs attention until it's solved. What has just happened goes to
 * say() or complain() instead. `find()` gives everything that counts right now, see warnings.mjs:
 * [{ id, title, text, actions: [{ label, run, waiting, main }], solved, about, symbol }].
 *
 * A card stays as long as its cause. Someone can put it away, and then the bell in the title bar still counts it.
 * `waiting` stands in the card while `run` works, and then what it returns or throws. `solved()` gives a few words for
 * the moment when the cause is gone, or null. `about` names what a warning is about if that can change, such as several
 * servers: when something new is among it, a card that was put away comes back.
 */
export function createNotices(find) {
  const away = new Map(); // what was put away: id -> what it was about
  let list = [];

  const putAway = (id) => away.set(id, list.find((notice) => notice.id === id)?.about ?? []);
  const isAway = ({ id, about = [] }) => away.has(id) && about.every((one) => away.get(id).includes(one));

  async function act(card, id, label) {
    const action = list.find((notice) => notice.id === id)?.actions.find((one) => one.label === label);
    if (!action) return;
    const result = card.querySelector('.notice-result');
    const lock = (locked) => { for (const node of card.querySelectorAll('.notice-actions button')) node.disabled = locked; };
    setText(result, action.waiting ?? '');
    lock(true);
    try { setText(result, await action.run() ?? ''); } catch (error) { setText(result, error.message); } finally { lock(false); }
  }

  function make({ id, symbol = 'warning' }) {
    const close = button('icon-button notice-close', '', () => { putAway(id); render(); });
    close.title = 'Put away';
    close.setAttribute('aria-label', 'Put away');
    close.append(icon('close'));
    return el('li', 'notice', icon(symbol),
      el('div', 'notice-copy', el('h2', 'notice-title'), el('p', 'notice-text'), el('p', 'notice-result'), el('div', 'notice-actions')), close);
  }
  function update(card, { id, title, text, actions }) {
    setText(card.querySelector('.notice-title'), title);
    setText(card.querySelector('.notice-text'), text);
    sync(card.querySelector('.notice-actions'), actions, {
      key: ({ label }) => label,
      make: ({ label }) => button('button', label, () => { void act(card, id, label); }),
      update(node, { main }) { node.className = `button ${main ? 'button-primary' : 'button-secondary'}`; },
    });
  }

  function render() {
    const before = list;
    list = find();
    for (const { id, solved } of before) {
      if (list.some((notice) => notice.id === id)) continue;
      away.delete(id);
      const words = solved?.();
      if (words) say(words);
    }
    const shown = list.filter((notice) => !isAway(notice));
    for (const { id } of shown) away.delete(id);
    sync($('notices'), shown, { key: ({ id }) => id, make, update });
    const bell = $('notices-button');
    bell.hidden = !list.length;
    bell.setAttribute('aria-expanded', String(shown.length > 0));
    badge(bell, list.length, `${list.some(({ symbol }) => symbol) ? 'notification' : 'warning'}${list.length === 1 ? '' : 's'}`);
  }

  $('notices-button').addEventListener('click', () => {
    if (list.some(isAway)) away.clear();
    else for (const { id } of list) putAway(id);
    render();
  });
  // Without a network, some warnings would blame the wrong one.
  for (const kind of ['online', 'offline']) window.addEventListener(kind, render);
  // Time alone also changes what counts, see REST_MS in warnings.mjs.
  setInterval(render, 15_000);

  return { render };
}
