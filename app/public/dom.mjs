/** Small helpers for building the page. Text always goes in through textContent, never as HTML. */

export const $ = (id) => document.getElementById(id);

/** el('p', 'class names', 'text' or child nodes...) */
export function el(tag, className = '', ...content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...content.filter((part) => part !== null && part !== undefined));
  return node;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

export function button(className, text, onClick) {
  const node = el('button', className, text);
  node.type = 'button';
  if (onClick) node.addEventListener('click', onClick);
  return node;
}

/** Changes the text only when it's different, so a selection stays and screen readers don't repeat it. */
export function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

/** Moves a slider and fills it up to there. */
export function paintRange(node, value) {
  if (Number(node.value) !== value) node.value = value;
  node.classList.add('filled');
  node.style.setProperty('--part', (value - node.min) / (node.max - node.min));
}

/** The tabs in `nav`: a click or an arrow key shows the part that belongs to one. Gives { tabs, choose(tab) }. */
export function makeTabs(nav) {
  const tabs = [...nav.children];
  function choose(tab, { focus = false } = {}) {
    for (const other of tabs) {
      const chosen = other === tab;
      other.setAttribute('aria-selected', String(chosen));
      other.tabIndex = chosen ? 0 : -1;
      $(other.getAttribute('aria-controls')).hidden = !chosen;
    }
    if (focus) tab.focus();
  }
  for (const tab of tabs) tab.addEventListener('click', () => choose(tab));
  nav.addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const shown = tabs.filter((tab) => !tab.hidden);
    choose(shown[(shown.indexOf(document.activeElement) + step + shown.length) % shown.length], { focus: true });
  });
  return { tabs, choose };
}

/**
 * Makes a list show `items` and keeps the elements that are already there, with their focus and scroll position.
 * key(item) names an item, make(item) builds its element once, update(element, item) fills it in.
 */
export function sync(list, items, { key, make, update }) {
  const names = items.map((item) => String(key(item)));
  const wanted = new Set(names);
  const old = new Map();
  // What is gone goes first, so the others needn't move: a moved element would play its animation again.
  for (const node of [...list.children]) {
    if (wanted.has(node.dataset.key) && !old.has(node.dataset.key)) old.set(node.dataset.key, node);
    else node.remove();
  }
  let place = list.firstElementChild;
  items.forEach((item, index) => {
    let node = old.get(names[index]);
    if (!node) {
      node = make(item);
      node.dataset.key = names[index];
    }
    if (node === place) place = place.nextElementSibling;
    else list.insertBefore(node, place);
    update?.(node, item);
  });
}

const characters = new Intl.Segmenter();

/** The first letter or emoji of a name, for the round pictures. */
export function initial(name) {
  const [first] = characters.segment(name.trim());
  return first ? first.segment.toUpperCase() : '?';
}

/** One of Caelis' eight avatar colours. */
export function paintTone(node, tone) {
  for (let i = 0; i < 8; i++) node.classList.toggle(`avatar-${i}`, i === tone % 8);
}

/** A steady colour number for a text, such as a server's ID. */
export function toneOf(text) {
  let sum = 0;
  for (const letter of text) sum = (sum * 31 + letter.codePointAt(0)) % 9973;
  return sum % 8;
}

export const clock = (time) => new Date(time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** For lists: the time for today, otherwise the day. */
export function when(time, now = Date.now()) {
  const day = dayName(time, now);
  if (day === 'Today') return clock(time);
  if (day === 'Yesterday') return day;
  const date = new Date(time);
  return date.toLocaleDateString([], { day: 'numeric', month: 'short', ...(date.getFullYear() !== new Date(now).getFullYear() && { year: 'numeric' }) });
}

/** The small number for unread messages. */
export function badge(node, count, what = count === 1 ? 'new message' : 'new messages') {
  let mark = node.querySelector('.unread');
  if (!count) { mark?.remove(); return; }
  if (!mark) node.append(mark = el('span', 'unread'));
  setText(mark, count > 99 ? '99+' : String(count));
  mark.title = `${count > 99 ? 'More than 99' : count} ${what}`;
}

/** "Today", "Yesterday" or a date. */
export function dayName(time, now = Date.now()) {
  const date = new Date(time);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', ...(date.getFullYear() !== today.getFullYear() && { year: 'numeric' }) });
}

let statusTimer = null;
let errorTimer = null;

/** What just happened, in the title bar. */
export function say(text) {
  $('action-status').textContent = text;
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { $('action-status').textContent = ''; }, 5000);
}

/** What went wrong, at the bottom. A click closes it. */
export function complain(error) {
  show(typeof error === 'string' ? error : error.message, false);
}

/** The same box in calm colours, for news that is too long for `say()`. */
export const inform = (text) => show(text, true);

function show(text, calm) {
  $('action-error').textContent = text;
  $('action-error').classList.toggle('calm', calm);
  $('action-error').hidden = false;
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => { $('action-error').hidden = true; }, 7000);
}
