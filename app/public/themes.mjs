import { ask, uploadFont } from './api.mjs';
import { $, button, complain, el, say, setText, sync } from './dom.mjs';
import { openFont } from './fonts.mjs';
import { COLORS, FONTS, LOOK_LIMITS, MORE_COLORS, THEMES, cleanThemeName, dress, familyOf, paint, themeOf, unpackTheme } from './look.mjs';
import { setGround } from './pictures.mjs';
import { paintSky } from './sky.mjs';

/**
 * Your themes and fonts: the category "Look" in the settings, and bringing them onto the page. What a theme is and
 * which colours follow from it stands in look.mjs. At the start, /look.css has set the same already.
 */

const NAMES = { background: 'Background', side: 'Side column', accent: 'Buttons and your messages', text: 'Text', icons: 'Icons and highlights', links: 'Links and text buttons', online: 'Online', waiting: 'Warnings', problem: 'Errors', stars: 'Stars' };
/** The place on the page that shows what a colour is as long as nobody has chosen it. */
const SHOWN = { icons: '--violet', links: '--link', online: '--live', waiting: '--wait', problem: '--danger', stars: '--star' };

const newId = () => `own-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
const list = new Intl.ListFormat('en');

/** `repaint` draws again what has got its colour from the page and not from the stylesheet. */
export function createThemes({ repaint }) {
  let look = { theme: THEMES[0].id, own: [], text: null, headings: null };
  let fonts = [];
  let painted = paint(THEMES[0].colors);
  let timer = null;
  let frame = 0;

  const isOwn = (theme) => look.own.includes(theme);
  const painter = new Map(); // colours as text -> painted, for the small pictures
  function paintOnce(colors) {
    const key = JSON.stringify(colors);
    if (!painter.has(key)) {
      if (painter.size > 60) painter.clear();
      painter.set(key, paint(colors));
    }
    return painter.get(key);
  }

  /** Brings the look onto the page. */
  function apply() {
    painted = paintOnce(themeOf(look).colors);
    const { style } = document.documentElement;
    for (const [name, value] of Object.entries({ 'color-scheme': painted.scheme, ...painted.variables, ...dress(look) })) style.setProperty(name, value);
    setGround(painted.variables['--ink-1']);
    paintSky();
  }

  /** Shows a change that is waiting for the next frame. */
  function show() {
    cancelAnimationFrame(frame);
    frame = 0;
    apply();
    render();
  }

  async function save() {
    clearTimeout(timer);
    timer = null;
    if (frame) show(); // without a visible window, there is no next frame
    repaint();
    await ask('look', look);
  }
  /** After every change. Someone who moves through the colours sees each at once, and only the last one is saved. */
  function changed() {
    frame ||= requestAnimationFrame(show);
    clearTimeout(timer);
    timer = setTimeout(() => save().catch((error) => say(error.message)), 300);
  }

  $('settings-panel').addEventListener('close', () => { if (timer) save().catch((error) => say(error.message)); });

  const tell = (...content) => $('theme-status').replaceChildren(...content);

  function addTheme({ name, colors }) {
    if (look.own.length >= LOOK_LIMITS.themes) {
      tell(`You already have ${LOOK_LIMITS.themes} themes of your own. Remove one first.`);
      return null;
    }
    // A second one with the same name gets a number.
    let free = name;
    for (let number = 2; look.own.some((theme) => theme.name === free); number++) free = `${Array.from(name).slice(0, LOOK_LIMITS.name - 4).join('')} ${number}`;
    const theme = { id: newId(), name: free, colors: { ...colors } };
    look.own.push(theme);
    look.theme = theme.id;
    return theme;
  }

  function choose(id) {
    look.theme = id;
    tell();
    changed();
    show(); // at once, so the keyboard finds its place
  }

  /** Changes a colour. The ready-made themes stay as they are: a new one of your own begins with their colours. */
  function setColor(name, value) {
    let theme = themeOf(look);
    if (!isOwn(theme)) theme = addTheme({ name: 'My theme', colors: theme.colors });
    if (theme && value) theme.colors[name] = value;
    else if (theme) delete theme.colors[name];
    changed();
  }

  // ---- The themes ----

  function renderThemes() {
    sync($('theme-list'), [...THEMES, ...look.own], {
      key: ({ id }) => id,
      make({ id }) {
        const node = button('theme-choice', '', () => choose(id));
        node.append(el('span', 'theme-sample', el('i'), el('b'), el('b'), el('em')), el('span', 'theme-choice-name'));
        node.setAttribute('role', 'radio');
        return node;
      },
      update(node, theme) {
        const { variables } = paintOnce(theme.colors);
        for (const [name, from] of [['--a', '--velvet-1'], ['--b', '--ink-1'], ['--c', '--violet-fill'], ['--d', '--text'], ['--e', '--ink-3']]) node.style.setProperty(name, variables[from]);
        const chosen = theme.id === look.theme;
        node.classList.toggle('active', chosen);
        node.setAttribute('aria-checked', String(chosen));
        node.tabIndex = chosen ? 0 : -1;
        setText(node.querySelector('.theme-choice-name'), theme.name);
        node.title = theme.name;
      },
    });
  }
  $('theme-list').addEventListener('keydown', (event) => {
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const nodes = [...$('theme-list').children];
    const next = nodes[(nodes.indexOf(document.activeElement) + step + nodes.length) % nodes.length];
    next.focus();
    choose(next.dataset.key);
  });

  // ---- The colours ----

  const rows = new Map();
  for (const name of [...COLORS, ...MORE_COLORS]) {
    const input = Object.assign(el('input', 'theme-color'), { type: 'color', id: `color-${name}` });
    input.addEventListener('input', () => setColor(name, input.value));
    const label = el('label', '', NAMES[name]);
    label.htmlFor = input.id;
    const back = MORE_COLORS.includes(name) ? button('text-button', 'Automatic', () => setColor(name, null)) : null;
    if (back) back.title = 'Let it follow from the other colours';
    $(back ? 'more-colors' : 'main-colors').append(el('div', 'theme-color-row', input, label, back));
    rows.set(name, { input, back });
  }

  function renderColors() {
    const theme = themeOf(look);
    for (const [name, { input, back }] of rows) {
      const value = theme.colors[name] ?? painted.variables[SHOWN[name]];
      if (input.value !== value) input.value = value;
      if (back) back.hidden = !theme.colors[name];
    }
    const { corrected } = painted;
    $('color-note').hidden = !corrected.length;
    setText($('color-note'), corrected.length ? `${list.format(corrected.map((name) => `“${NAMES[name]}”`))} ${corrected.length > 1 ? 'are' : 'is'} shown a little lighter or darker than you chose, so that all text stays readable.` : '');
    $('own-theme').hidden = !isOwn(theme);
    if (document.activeElement !== $('theme-name')) $('theme-name').value = theme.name;
  }

  $('theme-name').maxLength = LOOK_LIMITS.name;
  $('theme-name').addEventListener('change', ({ target }) => {
    const theme = themeOf(look);
    const name = cleanThemeName(target.value);
    if (name && isOwn(theme)) theme.name = name;
    target.value = theme.name;
    changed();
  });
  $('theme-name').addEventListener('keydown', (event) => { if (event.key === 'Enter') event.target.blur(); });

  $('theme-remove').addEventListener('click', () => {
    const theme = themeOf(look);
    const place = look.own.indexOf(theme);
    if (place < 0) return;
    look.own.splice(place, 1);
    choose(THEMES[0].id);
    tell(`“${theme.name}” was removed. `, button('text-button', 'Undo', () => {
      if (look.own.length < LOOK_LIMITS.themes) look.own.splice(place, 0, theme);
      choose(look.own.includes(theme) ? theme.id : look.theme);
    }));
    $('theme-list').querySelector('.active').focus();
  });

  // ---- Theme files ----

  $('theme-open').addEventListener('click', () => $('theme-file').click());
  $('theme-file').addEventListener('change', async ({ target }) => {
    const [file] = target.files;
    if (!file) return;
    const found = file.size <= LOOK_LIMITS.file ? unpackTheme(await file.text().catch(() => '')) : null;
    target.value = '';
    if (!found) return tell('This isn’t a theme from CaelisLux.');
    const theme = addTheme(found);
    if (!theme) return;
    tell(`“${theme.name}” was added.`);
    changed();
  });
  $('theme-save').addEventListener('click', async () => {
    try {
      if (timer) await save();
      const { saved, name } = await ask('look/save', { theme: look.theme });
      tell(`Saved in Downloads\\CaelisLux as “${name}”. `, button('text-button', 'Show in folder', () => { ask('file/show', { saved }).catch(complain); }));
    } catch (error) { tell(error.message); }
  });

  // ---- The fonts ----

  /** Fonts that were there at the start stand in /look.css. New ones are added here. */
  function useFont({ id, variable }) {
    const face = new FontFace(familyOf(id), `url("/font/${id}")`, { display: 'block', ...variable && { weight: '100 900' } });
    document.fonts.add(face);
    return face;
  }
  const faces = new Map(); // id -> FontFace

  function fillSelect(select, first, chosen, hidden = null) {
    const key = JSON.stringify([fonts, hidden]);
    if (select.dataset.key !== key) {
      const option = ({ id, name }) => Object.assign(el('option', '', name), { value: id });
      const group = (label, entries) => {
        const node = Object.assign(el('optgroup', '', ...entries.map(option)), { label });
        return entries.length ? node : null;
      };
      select.replaceChildren(...[option({ id: '', name: first }), group('Your fonts', fonts), group('Fonts of Windows', FONTS.filter(({ id }) => id !== hidden))].filter(Boolean));
      select.dataset.key = key;
    }
    if (select.value !== (chosen ?? '')) select.value = chosen ?? '';
  }

  function renderFonts() {
    fillSelect($('font-text'), 'Segoe UI (standard)', look.text, 'segoe');
    fillSelect($('font-headings'), 'Same as the text', look.headings);
    sync($('font-list'), fonts, {
      key: ({ id }) => id,
      make({ id, name }) {
        const remove = button('button button-danger', 'Remove', () => { void removeFont(id); });
        remove.ariaLabel = `Remove the font ${name}`;
        const title = el('span', 'manage-name', name);
        title.style.fontFamily = `"${familyOf(id)}", var(--font-ui)`;
        return el('li', 'manage-row', el('div', 'manage-copy', title), el('div', 'manage-buttons', remove));
      },
    });
  }

  for (const [id, part] of [['font-text', 'text'], ['font-headings', 'headings']]) {
    $(id).addEventListener('change', ({ target }) => { look[part] = target.value || null; changed(); });
  }

  async function removeFont(id) {
    try {
      if (timer) await save();
      await ask('look/font/remove', { font: id });
    } catch (error) { return void setText($('font-status'), error.message); }
    fonts = fonts.filter((font) => font.id !== id);
    for (const part of ['text', 'headings']) if (look[part] === id) look[part] = null;
    if (faces.has(id)) document.fonts.delete(faces.get(id));
    faces.delete(id);
    setText($('font-status'), '');
    apply();
    render();
  }

  $('font-add').addEventListener('click', () => $('font-file').click());
  $('font-file').addEventListener('change', async ({ target }) => {
    const [file] = target.files;
    if (!file) return;
    $('font-add').disabled = true;
    setText($('font-status'), 'Adding…');
    try {
      const font = await uploadFont(await openFont(file));
      fonts.push(font);
      faces.set(font.id, useFont(font));
      look.text = font.id;
      setText($('font-status'), `“${font.name}” was added and is now the font of your text.`);
      changed();
    } catch (error) { setText($('font-status'), error.message); }
    target.value = '';
    $('font-add').disabled = false;
    render();
  });

  function render() {
    if (!$('settings-panel').open) return;
    renderThemes();
    renderColors();
    renderFonts();
  }

  return {
    render,
    load({ fonts: own, ...rest }) {
      if (timer) return; // you are just changing it
      look = rest;
      fonts = own;
      apply();
    },
  };
}
