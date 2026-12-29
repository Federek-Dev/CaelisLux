import { button, el, icon } from './dom.mjs';
import { richText } from './rich-text.mjs';

/**
 * The window for what's new and for messages to everyone: a night scene, a text, and a button. tools/news shows the same
 * one while a message is being written.
 */

export const LABELS = { update: 'What’s new', news: 'News', warning: 'Please read', party: 'Good news' };

function draw(tag, attributes, ...children) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
  node.append(...children);
  return node;
}
/** [x, y, size]. Every third one twinkles. */
const STARS = [[22, 30, 1.1], [58, 74, 0.8], [86, 22, 1.5], [121, 52, 0.9], [150, 18, 1], [176, 84, 1.2], [203, 38, 0.8], [232, 64, 1.5], [258, 20, 1], [281, 92, 0.9], [306, 46, 1.2], [334, 16, 0.8], [352, 78, 1.4], [378, 34, 0.9], [398, 104, 0.8], [492, 26, 1.3], [508, 84, 0.9], [527, 52, 1.1], [545, 18, 0.8], [38, 108, 1], [138, 112, 0.8], [472, 118, 1]];
const PAPERS = [[34, 24, 20], [74, 60, 70], [112, 30, 140], [148, 78, 35], [190, 26, 95], [226, 70, 160], [262, 36, 15], [300, 82, 60], [328, 28, 120], [366, 62, 40], [392, 20, 85], [486, 40, 10], [512, 92, 130], [538, 30, 65]];

/** Hills at night, with a cat that looks at the moon. The colours come from lux.css. */
function scene(kind) {
  const cat = draw('g', { class: 'news-cat', transform: 'translate(446 150)' },
    draw('path', { d: 'M-13 2C-18-14-11-25-6-29H6C11-25 18-14 13 2Z' }), draw('ellipse', { cx: 0, cy: -35, rx: 10.5, ry: 8.8 }),
    draw('path', { d: 'M-10-36-9.5-50-1.5-42ZM10-36 9.5-50 1.5-42Z' }), draw('path', { class: 'news-tail', d: 'M10-2C24 0 30-10 25-18' }));
  const papers = kind === 'party' ? PAPERS.map(([x, y, turn], index) => draw('rect', { class: `news-paper paper-${index % 5}`, x: x - 3, y: y - 2, width: 7, height: 4, rx: 1, transform: `rotate(${turn} ${x} ${y})` })) : [];
  return draw('svg', { class: 'news-scene', viewBox: '0 0 560 190', preserveAspectRatio: 'xMaxYMax slice', 'aria-hidden': 'true' },
    ...STARS.map(([cx, cy, r], index) => draw('circle', { class: index % 3 ? 'news-star' : 'news-star twinkles', cx, cy, r })),
    ...kind === 'warning' ? [] : [draw('path', { class: 'news-meteor', d: 'M250 30 320 8' })],
    ...[58, 45].map((r) => draw('circle', { class: 'news-glow', cx: 446, cy: 58, r })), draw('circle', { class: 'news-moon', cx: 446, cy: 58, r: 32 }),
    ...[[436, 48, 6], [457, 64, 8], [441, 72, 3.5]].map(([cx, cy, r]) => draw('circle', { class: 'news-crater', cx, cy, r })), ...papers,
    draw('path', { class: 'news-hill-1', d: 'M0 140C70 104 130 108 214 134S400 160 560 104V190H0Z' }), draw('path', { class: 'news-hill-2', d: 'M0 160C96 128 176 136 260 156S430 128 560 148V190H0Z' }), cat,
    draw('path', { class: 'news-hill-3', d: 'M0 176C120 158 220 172 320 166S480 138 560 160V190H0Z' }));
}

/**
 * Gives the card. `kind` is one of LABELS. `parts`: [{ heading, lead, text }], and all but the text can be missing. `note` stands beside the
 * buttons, `more` are further ones: [label, run]. `close()` belongs to the main button and the ✕. `onLink(href)`: see richText().
 */
export function newsCard({ kind, title, parts, note = '', more = [], close, onLink }) {
  const shut = button('icon-button news-close', '', close);
  Object.assign(shut, { title: 'Close', ariaLabel: 'Close' });
  shut.append(icon('close'));
  const body = el('div', 'news-body', ...parts.flatMap(({ heading: name, lead, text }) => [...name ? [el('h3', 'news-part', name)] : [], ...lead ? [el('p', 'news-lead', lead)] : [], el('div', 'rich-text', ...richText(text, onLink))]));
  body.tabIndex = 0; // so the keyboard can scroll it, and no button is pressed by someone who was just typing
  body.setAttribute('role', 'document');
  body.classList.add('fresh'); // it has the focus from the start, and a frame around it would only look like a mistake
  body.addEventListener('blur', () => body.classList.remove('fresh'), { once: true });
  const card = el('section', 'settings-card news-card',
    el('header', 'news-banner', scene(kind), el('div', 'news-heading', el('span', 'news-label', kind === 'warning' ? icon('warning') : null, LABELS[kind]), el('h2', 'news-title', title)), shut), body,
    el('footer', 'news-foot', el('span', 'news-note', note), ...more.map(([label, run]) => button('button button-secondary', label, run)), button('button button-primary', 'Got it', close)));
  card.dataset.kind = kind;
  return card;
}
