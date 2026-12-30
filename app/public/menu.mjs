import { $, el, icon } from './dom.mjs';

/** The menu that a right click opens. It looks and behaves like the one for messages in Caelis. */

const menu = $('menu');
let owner = null; // what the menu belongs to; it stays highlighted
let origin = null; // gets the focus back
let place = [0, 0]; // where it was opened
let goBack = null; // from a second page to the first one

export function closeMenu({ focus = false } = {}) {
  if (menu.hidden) return;
  menu.hidden = true;
  owner?.classList.remove('menu-open');
  if (focus) origin?.focus();
  owner = origin = null;
}

/**
 * openMenu(event, element, 'Name of the menu', entries) from a contextmenu or click event. An entry is
 * { icon, label, note, danger, action }, where `icon` can also be an element, { icon, label, more: [entries] } for a second page, { title } above a group,
 * { node } for something else, such as a slider, or 'line' between two.
 */
export function openMenu(event, element, label, entries, { focus = element } = {}) {
  event.preventDefault();
  closeMenu();
  owner = element;
  origin = focus;
  owner.classList.add('menu-open');
  (element.closest('dialog') ?? document.fullscreenElement ?? document.body).append(menu); // a window covers everything that isn't in it, and so does a picture in full screen
  menu.setAttribute('aria-label', label);
  // The menu key on the keyboard has no pointer position.
  const box = element.getBoundingClientRect();
  place = event.clientX || event.clientY ? [event.clientX, event.clientY] : [box.left + 24, box.bottom];
  menu.hidden = false;
  show(entries);
}

const items = () => [...menu.querySelectorAll('button, input')].filter((node) => node.checkVisibility());

/** Fills the menu. `back` leads from a second page to the first one, with the focus on where you came from. */
function show(entries, back = null) {
  goBack = back;
  // A line stands only between two things.
  const nodes = entries.filter((entry, index) => entry !== 'line' || (index > 0 && ![undefined, 'line'].includes(entries[index + 1]))).map((entry) => {
    if (entry === 'line') return Object.assign(el('div', 'menu-line'), { role: 'separator' });
    if (entry.title) return el('div', 'menu-title', entry.title);
    if (entry.node) return entry.node;
    const node = el('button', entry.danger ? 'danger' : '', typeof entry.icon === 'string' ? icon(entry.icon) : entry.icon, el('span', 'menu-label', entry.label, entry.note ? el('small', '', entry.note) : null), entry.more ? icon('next') : null);
    node.type = 'button';
    node.setAttribute('role', 'menuitem');
    if (entry.more) node.ariaHasPopup = 'menu';
    node.addEventListener('click', () => {
      if (entry.more) return show([{ icon: 'prev', label: entry.label, back: true }, 'line', ...entry.more], () => { show(entries); items().find((other) => other.dataset.label === entry.label)?.focus(); });
      if (entry.back) return goBack();
      closeMenu({ focus: true });
      entry.action();
    });
    node.dataset.label = entry.label;
    return node;
  });
  menu.replaceChildren(...nodes);
  menu.style.left = `${Math.max(8, Math.min(place[0], innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(place[1], innerHeight - menu.offsetHeight - 8))}px`;
  items()[back ? 1 : 0].focus();
}

menu.addEventListener('keydown', (event) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
  if (step) {
    event.preventDefault();
    const all = items();
    all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
  } else if (event.key === 'ArrowLeft' && goBack && document.activeElement.type !== 'range') goBack();
  else if (event.key === 'ArrowRight' && document.activeElement.ariaHasPopup) document.activeElement.click();
  else if (event.key === 'Escape' || event.key === 'Tab') {
    event.preventDefault();
    event.stopPropagation();
    closeMenu({ focus: true });
  }
});
menu.addEventListener('contextmenu', (event) => event.preventDefault());
document.addEventListener('mousedown', (event) => { if (!event.target.closest('#menu')) closeMenu(); });
// It belongs to something that has moved then. New messages that scroll the chat don't matter to the menu of a server.
document.addEventListener('scroll', (event) => { if (owner && event.target.contains(owner)) closeMenu(); }, { capture: true, passive: true });
window.addEventListener('blur', () => closeMenu());
window.addEventListener('resize', () => closeMenu());
document.addEventListener('fullscreenchange', () => closeMenu());
