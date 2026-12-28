import { LIMITS, cleanColor, cleanServerName } from '../../shared/text.mjs';

/**
 * Themes: what one is, and every colour of the page that follows from it. Nothing in here touches the page, because the
 * local part uses it too: for /look.css and for the bar of the window.
 *
 * People choose a few colours. All others follow from them in the same way as in the standard look: as much lighter or
 * darker, as colourful, and turned as far. On a light background, lighter and darker swap. Text that would be hard to
 * read is always corrected, so nobody can lock themselves out, not even with a theme from someone else.
 */

export const LOOK_LIMITS = Object.freeze({ themes: 20, name: LIMITS.serverNameMax, fonts: 10, fontBytes: 20 * 1024 ** 2, file: 4096 });

export const COLORS = Object.freeze(['background', 'side', 'accent', 'text']);
/** These follow from the others as long as nobody has chosen them. */
export const MORE_COLORS = Object.freeze(['icons', 'links', 'online', 'waiting', 'problem', 'stars']);

/** The ready-made themes. The first one is the standard look. */
export const THEMES = Object.freeze([
  { id: 'lux', name: 'Lux', colors: { background: '#181322', side: '#371657', accent: '#8040da', text: '#f2edf7' } },
  { id: 'nox', name: 'Nox', colors: { background: '#0c0a10', side: '#1d0a2b', accent: '#6d2fc0', text: '#ece6f3' } },
  { id: 'ocean', name: 'Ocean', colors: { background: '#0f1826', side: '#123a5e', accent: '#1f6fd6', text: '#e9f1fa' } },
  { id: 'forest', name: 'Forest', colors: { background: '#111a16', side: '#173f30', accent: '#1f7a52', text: '#ebf4ee' } },
  { id: 'ember', name: 'Ember', colors: { background: '#1d1411', side: '#572012', accent: '#c0431d', text: '#f9ede6' } },
  { id: 'graphite', name: 'Graphite', colors: { background: '#18191b', side: '#292b2f', accent: '#4a66c9', text: '#eeeff1' } },
  { id: 'daylight', name: 'Daylight', colors: { background: '#faf8fd', side: '#e4d8f7', accent: '#7a3bd0', text: '#241a33' } },
  { id: 'blossom', name: 'Blossom', colors: { background: '#fff8f9', side: '#f9d5df', accent: '#c02f66', text: '#3a1c28' } },
].map(({ colors, ...rest }) => Object.freeze({ ...rest, colors: Object.freeze(colors) })));

/** Every colour of the standard look. The same ones stand in lux.css. */
export const STANDARD = Object.freeze({
  '--ink-0': '#100c19', '--ink-1': '#181322', '--ink-2': '#211b2e', '--ink-3': '#2b243a', '--seam': '#332b42', '--seam-2': '#453b57',
  '--bar': '#161121', '--sheet': '#161122', '--chip-hover': '#372e49', '--line-hover': '#5b4a6c', '--scroll': '#54456a', '--scroll-hover': '#6e5c89',
  '--text': '#f2edf7', '--bright': '#ffffff', '--muted': '#bcb2cc', '--dim': '#9a8fab', '--placeholder': '#9d92ae',
  '--shade': '#0000003d', '--shade-strong': '#00000059', '--shadow': '#000000',
  '--violet-fill': '#8040da', '--violet-fill-hover': '#904eea', '--violet-ink': '#ffffff', '--violet': '#be93ff', '--link': '#be93ff', '--link-hover': '#d6b8ff',
  '--own-wait': '#ffe0a8', '--own-shade': '#0000003d', '--own-shade-strong': '#00000059',
  '--live': '#74e0b5', '--wait': '#f0c674', '--on-wait': '#1b1324', '--on-live': '#1b1324', '--danger': '#ff8f80', '--danger-bg': '#2a1418', '--danger-line': '#5c2a2f',
  '--velvet-0': '#240f3a', '--velvet-1': '#371657', '--velvet-2': '#4c2076', '--stage-0': '#5b2791', '--stage-1': '#361654', '--stage-2': '#1c0f2e', '--stage-3': '#100c19',
  '--side-field': '#0d0514', '--notice': '#1d1530', '--hint': '#2a1450',
  '--velvet-text': '#f4e9fd', '--side-bright': '#ffffff', '--velvet-muted': '#d3bfe8', '--lit': '#ffe9cf',
  '--side-text': '#f2edf7', '--side-muted': '#bcb2cc', '--side-dim': '#9a8fab', '--side-raised': '#2b243a', '--side-seam': '#453b57', '--side-shade': '#00000059', '--side-link': '#e2c9ff',
  '--side-live': '#74e0b5', '--side-wait': '#f0c674', '--side-danger': '#ff8f80', '--side-violet': '#be93ff',
  '--star': '#cfa6ff', '--star-soft': '#f4ecff', '--star-live': '#a8f0d4', '--star-line': '#b98af7',
});

// ---- Colours as people see them (OKLab) ----

const linear = (value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
const curved = (value) => (value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055);
const channels = (color) => [1, 3, 5].map((at) => linear(parseInt(color.slice(at, at + 2), 16) / 255));

/** [lightness from 0 to 1, a, b]. The last two say how colourful it is, and which colour. */
function toLab(color) {
  const [r, g, b] = channels(color);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

const between = (value, least, most) => Math.min(Math.max(value, least), most);

function toColor([lightness, a, b]) {
  const light = between(lightness, 0, 1);
  for (let strength = 1; ; strength *= 0.94) {
    const l = (light + 0.3963377774 * a * strength + 0.2158037573 * b * strength) ** 3;
    const m = (light - 0.1055613458 * a * strength - 0.0638541728 * b * strength) ** 3;
    const s = (light - 0.0894841775 * a * strength - 1.291485548 * b * strength) ** 3;
    const rgb = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
    // A screen can't show every colour. Then a paler one of the same kind is taken.
    if (strength < 0.02 || rgb.every((value) => value > -0.0005 && value < 1.0005)) {
      return `#${rgb.map((value) => Math.round(curved(between(value, 0, 1)) * 255).toString(16).padStart(2, '0')).join('')}`;
    }
  }
}

function brightness(color) {
  const [r, g, b] = channels(color);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** How well one colour can be read on the other: from 1 to 21. Text needs 4.5. */
export function contrast(one, other) {
  const [light, dark] = [brightness(one), brightness(other)].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** `share` of the second colour in the first one. */
export function mix(one, other, share) {
  const [from, to] = [one, other].map((color) => [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16)));
  return `#${from.map((value, index) => Math.round(value + (to[index] - value) * share).toString(16).padStart(2, '0')).join('')}`;
}

const worst = (color, surfaces) => Math.min(...surfaces.map((surface) => contrast(color, surface)));

/** The same colour, made lighter or darker until it can be read on all of these surfaces. */
export function readable(color, surfaces, least = 4.5) {
  if (worst(color, surfaces) >= least) return color;
  const end = worst('#ffffff', surfaces) >= worst('#000000', surfaces) ? 1 : 0;
  const [lightness, a, b] = toLab(color);
  for (let step = 1; step < 50; step++) {
    const way = step / 50;
    const next = toColor([lightness + (end - lightness) * way, a, b]);
    if (worst(next, surfaces) >= least) return next;
  }
  return end ? '#ffffff' : '#000000';
}

/** Black or white, whatever can be read better in a filled shape of this colour. */
const inkOn = (color) => (contrast('#ffffff', color) >= 4.5 ? '#ffffff' : contrast('#17101f', color) >= 4.5 ? '#17101f' : '#000000');

/** Neither black nor white text can be read well on a medium colour. So surfaces are always clearly dark or light. */
function asSurface(color) {
  const light = brightness(color) > 0.18;
  const [lightness, a, b] = toLab(color);
  let result = color;
  for (let step = 1; light ? brightness(result) < 0.42 : brightness(result) > 0.06; step++) result = toColor([lightness + (light ? 0.01 : -0.01) * step, a, b]);
  return result;
}

// ---- A whole theme ----

const turn = (a, b, angle) => [a * Math.cos(angle) - b * Math.sin(angle), a * Math.sin(angle) + b * Math.cos(angle)];

/** What `name` is to `from` in the standard look, applied to another colour. */
function like(name, from, color, light) {
  const [wanted, start, now] = [toLab(STANDARD[name]), toLab(STANDARD[from]), toLab(color)];
  const colourful = Math.hypot(wanted[1], wanted[2]) / Math.hypot(start[1], start[2]);
  let [a, b] = turn(now[1] * colourful, now[2] * colourful, Math.atan2(wanted[2], wanted[1]) - Math.atan2(start[2], start[1]));
  const step = wanted[0] - start[0];
  // Nearly white has hardly any colour of its own. What is darker than it may show more of it, or it would look grey.
  if (light && step > 0) {
    const strength = Math.min(1 + step * 11, Math.max(0.09 / Math.max(Math.hypot(a, b), 0.001), 1));
    [a, b] = [a * strength, b * strength];
  }
  // Beside black, small steps can't be seen. So what lies above it starts a little higher.
  return toColor([light ? now[0] - step : (step > 0 ? Math.max(now[0], 0.13) : now[0]) + step, a, b]);
}

/** A quieter text colour, as far from the text to the surface as in the standard look. */
function quieter(name, [text, surface], [ownText, ownSurface]) {
  const [wanted, from, to, now, under] = [STANDARD[name], STANDARD[text], STANDARD[surface], ownText, ownSurface].map(toLab);
  const way = (from[0] - wanted[0]) / (from[0] - to[0]);
  const colourful = Math.min(Math.hypot(wanted[1], wanted[2]) / Math.hypot(from[1], from[2]), 0.09 / Math.max(Math.hypot(now[1], now[2]), 0.001));
  return toColor([now[0] + (under[0] - now[0]) * way, now[1] * colourful, now[2] * colourful]);
}

/** The strongest text: nearly white on dark surfaces, nearly black on light ones. */
function strongest(text, light) {
  const [lightness, a, b] = toLab(text);
  return toColor([lightness + ((light ? 0 : 1) - lightness) * (light ? 0.5 : 0.9), a * 0.4, b * 0.4]);
}

const isStandard = (colors) => COLORS.every((name) => colors[name] === THEMES[0].colors[name]) && MORE_COLORS.every((name) => !colors[name]);

/**
 * All colours of a theme: { variables, scheme, corrected, window }. `corrected` names the chosen colours that are shown a
 * little different, so that everything stays readable. `window` is for the bar with Windows' own buttons.
 */
export function paint(colors) {
  if (isStandard(colors)) return { variables: { ...STANDARD }, scheme: 'dark', corrected: [], window: { bar: STANDARD['--bar'], symbols: '#c49af5' } };
  const corrected = [];
  const checked = (name, result) => {
    if (colors[name] && result !== colors[name]) corrected.push(name);
    return result;
  };
  const v = {};

  // The background, and what lies on it.
  const ground = checked('background', asSurface(colors.background));
  const light = brightness(ground) > 0.18;
  v['--ink-1'] = ground;
  for (const name of ['--ink-0', '--ink-2', '--ink-3', '--seam', '--seam-2', '--bar', '--sheet', '--chip-hover', '--line-hover', '--scroll', '--scroll-hover']) v[name] = like(name, '--ink-1', ground, light);
  Object.assign(v, light ? { '--shade': '#00000014', '--shade-strong': '#00000024', '--shadow': '#00000059' } : { '--shade': '#0000003d', '--shade-strong': '#00000059', '--shadow': '#000000' });

  // The side column and the start page, which have colours of their own.
  const side = checked('side', asSurface(colors.side));
  const sideLight = brightness(side) > 0.18;
  v['--velvet-1'] = side;
  for (const name of ['--velvet-0', '--velvet-2', '--stage-0', '--stage-1', '--stage-2', '--side-field', '--notice', '--hint']) v[name] = like(name, '--velvet-1', side, sideLight);

  // The start page ends in the background, unless one of them is dark and the other one light: then its text would vanish there.
  v['--stage-3'] = light === sideLight ? v['--ink-0'] : v['--velvet-0'];

  // Cards on the start page let a little of it through.
  const grounds = ['--ink-0', '--ink-1', '--ink-2', '--ink-3', '--bar', '--sheet', '--chip-hover'].map((name) => v[name]).concat(mix(v['--sheet'], v['--stage-0'], 0.1), mix(v['--ink-3'], '#000000', light ? 0.08 : 0));
  const text = checked('text', readable(colors.text, grounds, 5.5));
  v['--text'] = text;
  v['--bright'] = strongest(text, light);
  for (const name of ['--muted', '--dim', '--placeholder']) v[name] = readable(quieter(name, ['--text', '--ink-1'], [text, ground]), grounds);

  const sides = ['--velvet-0', '--velvet-1', '--velvet-2', '--stage-0', '--stage-1', '--stage-2', '--stage-3', '--notice', '--hint'].map((name) => v[name]);
  const [, sideA, sideB] = toLab(side);
  const sideText = readable(worst(text, sides) >= 6 ? text : toColor([sideLight ? 0.22 : 0.95, sideA * 0.25, sideB * 0.25]), sides, 5.5);
  v['--velvet-text'] = sideText;
  v['--side-bright'] = strongest(sideText, sideLight);
  // What the mouse is on, or what is chosen, gets a veil of the strongest text colour.
  const veiled = [...sides, mix(v['--velvet-2'], v['--side-bright'], 0.08)];
  v['--velvet-muted'] = readable(quieter('--velvet-muted', ['--velvet-text', '--velvet-1'], [sideText, side]), veiled);
  Object.assign(v, { '--side-text': sideText, '--side-muted': v['--velvet-muted'], '--side-raised': veiled.at(-1), '--side-seam': mix(side, v['--side-bright'], 0.24), '--side-shade': sideLight ? '#00000024' : '#00000059' });
  v['--side-dim'] = readable(quieter('--side-dim', ['--side-text', '--velvet-1'], [sideText, side]), veiled);
  v['--lit'] = sideLight ? v['--side-bright'] : readable(STANDARD['--lit'], sides);

  // Buttons, your own messages, icons and links.
  const { accent } = colors;
  const ink = inkOn(accent);
  v['--violet-fill'] = accent;
  v['--violet-ink'] = ink;
  const [accentLight, accentA, accentB] = toLab(accent);
  const hover = toColor([accentLight + (ink === '#ffffff' && contrast(ink, accent) < 5.4 ? -0.045 : 0.045), accentA, accentB]);
  v['--violet-fill-hover'] = contrast(ink, hover) >= 4.5 ? hover : accent;
  const highlight = toColor([light ? accentLight : Math.max(accentLight, Math.min(accentLight + 0.21, 0.76)), accentA * 0.85, accentB * 0.85]);
  v['--violet'] = checked('icons', readable(colors.icons ?? highlight, grounds));
  v['--link'] = checked('links', readable(colors.links ?? v['--violet'], grounds));
  v['--link-hover'] = readable(mix(v['--link'], v['--bright'], 0.4), grounds);
  v['--own-wait'] = readable(STANDARD['--own-wait'], [accent]);
  Object.assign(v, ink === '#ffffff' ? { '--own-shade': '#0000003d', '--own-shade-strong': '#00000059' } : { '--own-shade': '#ffffff3d', '--own-shade-strong': '#ffffff59' });

  // Colours that mean something.
  const problem = colors.problem ?? STANDARD['--danger'];
  v['--danger-bg'] = mix(ground, problem, light ? 0.1 : 0.12);
  v['--danger-line'] = mix(ground, problem, 0.36);
  v['--live'] = checked('online', readable(colors.online ?? STANDARD['--live'], grounds, 3)); // only dots and symbols, no text
  v['--wait'] = checked('waiting', readable(colors.waiting ?? STANDARD['--wait'], grounds));
  v['--on-wait'] = inkOn(v['--wait']);
  v['--danger'] = checked('problem', readable(problem, [...grounds, v['--danger-bg']]));
  v['--side-live'] = readable(colors.online ?? STANDARD['--live'], veiled, 3);
  v['--on-live'] = inkOn(v['--side-live']);
  v['--side-wait'] = readable(colors.waiting ?? STANDARD['--wait'], veiled);
  v['--side-danger'] = readable(problem, veiled);
  v['--side-violet'] = readable(v['--violet'], veiled);
  v['--side-link'] = readable(colors.links ?? mix(v['--side-violet'], sideText, 0.5), veiled);

  // In daylight, stars are only a hint of the colour of icons. Dark ones would look like dust.
  const star = (color) => colors.stars ?? (sideLight ? mix(v['--stage-1'], v['--side-violet'], 0.4) : color);
  Object.assign(v, { '--star': star(v['--side-violet']), '--star-soft': star(sideText), '--star-live': star(v['--side-live']), '--star-line': star(v['--side-violet']) });
  return { variables: v, scheme: light ? 'light' : 'dark', corrected, window: { bar: v['--bar'], symbols: readable(v['--violet'], [v['--bar']]) } };
}

// ---- Fonts ----

/** Fonts that come with Windows. Where one is missing, the usual one is shown. */
export const FONTS = Object.freeze([
  { id: 'segoe', name: 'Segoe UI' },
  { id: 'bahnschrift', name: 'Bahnschrift' }, { id: 'cascadia', name: 'Cascadia Mono' }, { id: 'comic', name: 'Comic Sans MS' }, { id: 'georgia', name: 'Georgia' },
  { id: 'ink', name: 'Ink Free' }, { id: 'sitka', name: 'Sitka Text' }, { id: 'trebuchet', name: 'Trebuchet MS' }, { id: 'verdana', name: 'Verdana' },
]);

export const isFontId = (value) => typeof value === 'string' && /^own-[0-9a-f]{24}$/.test(value);
/** The name under which the page knows a font: a font of your own has one that no installed font can have. */
export const familyOf = (id) => (isFontId(id) ? `caelis-${id}` : FONTS.find((font) => font.id === id)?.name ?? null);

const USUAL = '"Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, sans-serif';
const USUAL_HEADINGS = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
const USUAL_LABELS = 'Bahnschrift, "Segoe UI Variable Small", "Segoe UI", system-ui, sans-serif';

/** The fonts of the page. `headings: null` means the same font as the text. Codes and addresses always keep the usual one, so nobody mixes up their letters. */
export function dress({ text, headings }) {
  const own = familyOf(text);
  const head = familyOf(headings) ?? own;
  return {
    '--font-ui': own ? `"${own}", ${USUAL}` : USUAL,
    '--font-display': head ? `"${head}", ${USUAL_HEADINGS}` : USUAL_HEADINGS,
    '--font-stamp': own ? `"${own}", ${USUAL_LABELS}` : USUAL_LABELS,
    // Where you choose them, the page keeps its usual fonts, so a font full of symbols is no trap. Only the example there wears them.
    '--font-try': own ? `"${own}", ${USUAL}` : USUAL,
    '--font-try-display': head ? `"${head}", ${USUAL_HEADINGS}` : USUAL_HEADINGS,
    // Many font files have only one weight. Then the bold one is made from it.
    'font-synthesis': own || head ? 'weight style' : 'none',
  };
}

// ---- What is stored ----

/** The same rules as for the name of a server: one line, not too long. */
export const cleanThemeName = cleanServerName;

/** The colours of a theme, or null when one of them isn't a colour. */
export function cleanColors(value) {
  if (!value || typeof value !== 'object') return null;
  const colors = {};
  for (const name of COLORS) if (!(colors[name] = cleanColor(value[name]))) return null;
  for (const name of MORE_COLORS) {
    if (value[name] === undefined || value[name] === null) continue;
    if (!(colors[name] = cleanColor(value[name]))) return null;
  }
  return colors;
}

const isThemeId = (value) => typeof value === 'string' && /^own-[0-9a-f]{8,32}$/.test(value);

/** Checks a whole look: { theme, own: [{ id, name, colors }], text, headings }. What isn't right is left out, and the standard takes its place. */
export function cleanLook(value, files = []) {
  const own = [];
  for (const entry of Array.isArray(value?.own) ? value.own.slice(0, LOOK_LIMITS.themes) : []) {
    const [name, colors] = [cleanThemeName(entry?.name), cleanColors(entry?.colors)];
    if (name && colors && isThemeId(entry.id) && !own.some(({ id }) => id === entry.id)) own.push({ id: entry.id, name, colors });
  }
  const font = (id) => (files.some((file) => file.id === id) || FONTS.some((entry) => entry.id === id) ? id : null);
  return { theme: [...THEMES, ...own].find(({ id }) => id === value?.theme)?.id ?? THEMES[0].id, own, text: font(value?.text), headings: font(value?.headings) };
}

export const themeOf = (look) => [...THEMES, ...look.own].find(({ id }) => id === look.theme) ?? THEMES[0];

/** A theme as a file, to give to others. It holds a name and colours, nothing else. */
export const packTheme = ({ name, colors }) => `${JSON.stringify({ type: 'caelis-theme', version: 1, name, colors }, null, 2)}\n`;

/** Reads such a file: { name, colors }, or null when it isn't one. */
export function unpackTheme(content) {
  try {
    const { type, name, colors } = JSON.parse(content);
    const clean = { name: cleanThemeName(name), colors: cleanColors(colors) };
    return type === 'caelis-theme' && clean.name && clean.colors ? clean : null;
  } catch { return null; }
}
