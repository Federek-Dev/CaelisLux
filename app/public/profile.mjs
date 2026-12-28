import { PICTURE_LIMITS } from '/shared/files.mjs';
import { DESIGNS, LIMITS, cleanBio, cleanName, cleanUsername, countCharacters } from '/shared/text.mjs';
import { ask, uploadPicture } from './api.mjs';
import { NAME_RULE, USERNAME_RULE, confirmDialog, usernameInput } from './dialogs.mjs';
import { $, button, complain, el, inform, say, setText } from './dom.mjs';
import { createCard } from './people.mjs';
import { TONES, accentOf, makePicture, paintFace } from './pictures.mjs';
import { CHOICES, markStatus, ownStatus } from './status.mjs';

/** You: the corner at the bottom left, the card it opens, and the window for changing your profile. */

const DESIGN_NAMES = { glow: 'Glow', dusk: 'Dusk', stars: 'Stars', waves: 'Waves', plain: 'Plain' };
const PARTS = {
  avatar: { label: 'Picture', width: 256, height: 256, shape: 'round', limits: PICTURE_LIMITS.avatar },
  banner: { label: 'Banner', width: 960, height: 320, shape: 'wide', limits: PICTURE_LIMITS.banner }, // the same shape as .card-banner
};

/**
 * `app.profile` is the saved profile and `app.status` your status. `me()` gives { id, name, username, role, server, reach }:
 * `server` is the open one or null, and `reach` says whether others can see you there: 'online', 'offline', or null when
 * there is nobody yet. `withoutStatus()` names those who are too old for it. `rename(server)` asks for your name on one server.
 * `chooseStatus(status)` changes your status.
 */
export function createProfile({ app, me, withoutStatus, rename, chooseStatus }) {
  const panel = $('profile-panel');
  const corner = $('me-card');
  let wish = {}; // what was changed and not saved yet. New pictures are { file, url }.
  let busy = false;
  const card = createCard();
  const status = el('p', 'profile-status');
  status.setAttribute('role', 'status');

  const value = (field) => (field in wish ? wish[field] : app.profile[field]);
  function set(field, next) {
    if (wish[field]?.url) URL.revokeObjectURL(wish[field].url);
    if (next === app.profile[field]) delete wish[field];
    else wish[field] = next;
    tell('');
    renderEditor();
  }
  function tell(text, problem = false) {
    status.classList.toggle('problem', problem);
    setText(status, text);
  }

  async function choose(part, file) {
    if (!file || busy) return;
    tell('');
    try {
      const picture = await makePicture(file, PARTS[part], () => {
        busy = true;
        tell('Getting the GIF ready…');
        renderEditor();
      });
      busy = false;
      if (picture) set(part, { file: picture, url: URL.createObjectURL(picture) });
    } catch (error) {
      busy = false;
      tell(error.message, true);
      renderEditor();
    }
  }

  function pictureRow(part) {
    const { label } = PARTS[part];
    const input = el('input');
    Object.assign(input, { type: 'file', accept: 'image/*', hidden: true });
    input.addEventListener('change', () => { void choose(part, input.files[0]); input.value = ''; });
    const remove = button('button button-secondary', 'Remove', () => set(part, null));
    remove.ariaLabel = `Remove the ${label.toLowerCase()}`;
    const pick = button('button button-secondary', 'Choose', () => input.click());
    pick.ariaLabel = `Choose a ${label.toLowerCase()}`;
    const node = el('div', 'setting profile-drop', el('div', 'setting-row',
      el('div', 'setting-copy', el('span', 'setting-name', label), el('p', 'setting-summary', 'Any picture or GIF. You choose which part of it is shown.')),
      el('div', 'manage-buttons', input, remove, pick)));
    node.dataset.drop = '';
    const over = (on) => (event) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      node.classList.toggle('drop-ready', on);
      if (event.type === 'drop') void choose(part, event.dataTransfer.files[0]);
    };
    node.addEventListener('dragover', over(true));
    node.addEventListener('dragleave', over(false));
    node.addEventListener('drop', over(false));
    return { node, render: () => { remove.hidden = !value(part); } };
  }
  const rows = [pictureRow('avatar'), pictureRow('banner')];

  // ---- Colour and design ----

  const own = Object.assign(el('input', 'color-input'), { type: 'color', ariaLabel: 'Your own colour', title: 'Your own colour' });
  own.addEventListener('input', () => set('color', own.value));
  const swatches = TONES.map((tone, index) => {
    const node = button(`avatar-swatch avatar-${index}`, '', () => set('color', tone));
    node.ariaLabel = `Colour ${index + 1}`;
    node.dataset.color = tone;
    return node;
  });
  const colors = el('div', 'color-row', ...swatches, own);
  colors.setAttribute('role', 'group');
  colors.setAttribute('aria-label', 'Colour');

  const designs = el('div', 'design-row', ...DESIGNS.map((design) => {
    const node = button(`design-choice design-${design}`, '', () => set('design', design));
    node.append(el('span', 'design-sample'), DESIGN_NAMES[design]);
    node.dataset.design = design;
    return node;
  }));
  designs.setAttribute('role', 'group');
  designs.setAttribute('aria-label', 'Design');

  // ---- About you ----

  const bio = Object.assign(el('textarea', 'bio-input'), { id: 'profile-bio', rows: 4, placeholder: 'What others should know about you' });
  const count = el('span', 'bio-count');
  bio.addEventListener('input', () => {
    // An empty line at the end is no change.
    const next = bio.value.trimEnd() === app.profile.bio ? app.profile.bio : bio.value;
    set('bio', next);
  });
  const bioLabel = Object.assign(el('label', 'setting-name', 'About you'), { htmlFor: bio.id });

  // ---- Your name ----

  const nameInput = Object.assign(el('input', 'name-input'), { type: 'text', id: 'profile-name', maxLength: 64, autocomplete: 'off', spellcheck: false, placeholder: '2 to 32 characters' });
  nameInput.addEventListener('input', () => set('name', nameInput.value.trim() === app.profile.name ? app.profile.name : nameInput.value));
  // On one server you can have another name. Otherwise it would look as if a new name didn't arrive there.
  const hereText = el('span');
  const here = el('p', 'setting-summary', hereText, button('text-button inline-button', 'Change it', () => rename(me().server)));
  const nameRow = el('div', 'setting', Object.assign(el('label', 'setting-name', 'Name'), { htmlFor: nameInput.id }), nameInput, here);

  const username = usernameInput('profile-username');
  username.input.addEventListener('input', () => set('username', (cleanUsername(username.input.value) ?? username.input.value.trim()) === (app.profile.username ?? '') ? app.profile.username : username.input.value));
  const usernameHereText = el('span');
  const usernameHereChange = button('text-button inline-button', 'Change it', () => rename(me().server, { username: true }));
  const usernameHere = el('p', 'setting-summary', usernameHereText, usernameHereChange);
  const usernameRow = el('div', 'setting', Object.assign(el('label', 'setting-name', 'Username'), { htmlFor: username.input.id }), username.node,
    el('p', 'setting-summary', 'It tells you apart from others with the same name. Where someone else has it already, you get a number, like @mira2.'), usernameHere);

  // ---- Saving and closing ----

  const saveButton = button('button button-primary', 'Save', save);
  const cancel = button('button button-secondary', 'Cancel', () => panel.close());

  const changed = () => Object.keys(wish).length > 0;
  function forget() {
    for (const part of ['avatar', 'banner']) if (wish[part]?.url) URL.revokeObjectURL(wish[part].url);
    wish = {};
    fill();
  }
  function fill() {
    if (!('name' in wish)) nameInput.value = app.profile?.name ?? '';
    if (!('username' in wish)) username.input.value = app.profile?.username ?? '';
    if (!('bio' in wish)) bio.value = app.profile?.bio ?? '';
  }

  async function save() {
    if (busy) return;
    if ('name' in wish && !cleanName(wish.name)) { nameInput.focus(); return tell(NAME_RULE, true); }
    if ('username' in wish && !cleanUsername(wish.username)) { username.input.focus(); return tell(USERNAME_RULE, true); }
    if (cleanBio(value('bio')) === null) return tell(`The text can have up to ${LIMITS.bio} characters and ${LIMITS.bioLines} lines.`, true);
    busy = true;
    tell('Saving…');
    renderEditor();
    try {
      const changes = { ...wish };
      for (const part of ['avatar', 'banner']) if (changes[part]) changes[part] = await uploadPicture(part, changes[part].file);
      const { failed, numbered } = await ask('profile', changes);
      busy = false;
      // The news with the saved profile came before this answer.
      forget();
      tell('');
      panel.close();
      const names = (list) => list.map(({ server }) => `“${server}”`).join(' and ');
      const refused = (code) => names(failed.filter((problem) => problem.code === code));
      const news = [];
      let problem = false;
      if ('username' in changes) {
        const [taken, fixed, wait] = ['username-taken', 'username-fixed', 'username-wait'].map(refused);
        if (numbered.length) news.push(`Someone on ${names(numbered)} already has this username, so you’re ${[...new Set(numbered.map((one) => `@${one.username}`))].join(' and ')} there.`);
        if (taken) news.push(`Someone on ${taken} already has this username. Open that server to choose another one.`);
        if (fixed) news.push(`Your username stays the same on ${fixed} until the host updates the server.`);
        if (wait) news.push(`You can change your username only once a day on a server. ${wait} will get the new one later, you don’t have to do anything.`);
        problem = Boolean(taken || fixed);
      }
      if (refused('picture-not-allowed')) {
        news.push(`${refused('picture-not-allowed')} didn’t take the new picture. The server may need an update first.`);
        problem = true;
      }
      if (news.length) (problem ? complain : inform)(`Your profile is saved. ${news.join(' ')}`);
      else say(failed.some(({ code }) => !code?.startsWith('username-')) ? 'Saved. Some servers get your new profile the next time you connect.' : 'Your profile is saved.');
    } catch (error) {
      busy = false;
      tell(error.message, true);
    }
    renderEditor();
  }

  /** Closing by accident shouldn't lose what you changed. "Cancel" means it. */
  function tryClose() {
    if (busy) return;
    if (!changed()) return panel.close();
    confirmDialog('Discard your changes?', 'Your profile stays the way it was.', 'Discard', () => panel.close());
  }
  $('profile-close').addEventListener('click', tryClose);
  panel.addEventListener('mousedown', (event) => { if (event.target === panel) tryClose(); });
  // The browser lets a page refuse Escape only once in a row, so the key is handled before it gets there.
  panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); tryClose(); } });
  panel.addEventListener('close', (event) => {
    if (event.target !== panel || panel.open || busy) return;
    forget();
    tell('');
  });

  $('profile-preview').append(card.node);
  $('profile-fields').append(
    el('p', 'setting-summary profile-intro', 'Everyone on your servers sees this.'),
    nameRow, usernameRow,
    ...rows.map(({ node }) => node),
    el('div', 'setting', el('span', 'setting-name', 'Colour'), el('p', 'setting-summary', 'For your name, your letter and the design.'), colors),
    el('div', 'setting', el('span', 'setting-name', 'Design'), designs),
    el('div', 'setting', el('div', 'bio-head', bioLabel, count), bio));
  $('profile-footer').append(status, cancel, saveButton);

  function renderEditor() {
    if (!app.profile || !panel.open) return;
    const person = me();
    const [avatar, banner] = [value('avatar'), value('banner')];
    const color = accentOf({ id: person.id, color: value('color') });
    card.paint({ id: person.id, name: value('name').trim() || 'You', username: cleanUsername(value('username')), role: person.role, server: 'me', color: value('color'), design: value('design'), bio: value('bio').trim(),
      avatar: avatar?.url ? null : avatar, avatarUrl: avatar?.url, banner: banner?.url ? null : banner, bannerUrl: banner?.url });
    here.hidden = person.server?.state !== 'online' || person.name === app.profile.name;
    setText(hereText, `On “${person.server?.name}” you have a different name: ${person.name}.`);
    usernameHere.hidden = person.server?.state !== 'online' || !person.username || person.username === app.profile.username;
    setText(usernameHereText, `On “${person.server?.name}”, yours is @${person.username}.`);
    usernameHereChange.hidden = !person.server?.usernames;
    for (const row of rows) row.render();
    for (const swatch of swatches) {
      const active = swatch.dataset.color === color;
      swatch.classList.toggle('active', active);
      swatch.setAttribute('aria-pressed', String(active));
    }
    own.value = color;
    own.classList.toggle('active', !TONES.includes(color));
    designs.style.setProperty('--person', color);
    for (const node of designs.children) {
      const active = node.dataset.design === (value('design') ?? 'glow');
      node.classList.toggle('active', active);
      node.setAttribute('aria-pressed', String(active));
    }
    const length = countCharacters(value('bio').trimEnd());
    setText(count, `${length} / ${LIMITS.bio}`);
    count.classList.toggle('over-limit', length > LIMITS.bio);
    saveButton.disabled = busy || !changed();
    cancel.disabled = busy;
  }

  function edit() {
    if (!app.profile) return;
    if (corner.matches(':popover-open')) corner.hidePopover();
    if (!panel.open) panel.showModal();
    renderEditor();
  }

  // ---- The corner ----

  const mine = createCard();
  const options = CHOICES.map(([id, label, text]) => {
    const node = button('status-option', '', () => chooseStatus(id).catch(complain));
    Object.assign(node, { title: text, role: 'radio' });
    node.dataset.status = id;
    node.append(el('span', 'status-dot'), label);
    return node;
  });
  const choice = Object.assign(el('div', 'status-options', ...options), { role: 'radiogroup', ariaLabel: 'Your status' });
  const [explained, older] = [el('p', 'field-help'), el('p', 'field-help')];
  const statusPart = el('div', 'status-part', choice, explained, older);
  // As usual for a choice like this: Tab leads to the chosen one, and the arrow keys to the others.
  choice.addEventListener('keydown', (event) => {
    const step = { ArrowDown: 2, ArrowUp: -2, ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    options[(options.indexOf(document.activeElement) + step + options.length) % options.length].focus();
  });
  corner.append(mine.node, statusPart, el('div', 'card-actions', button('button button-primary', 'Edit profile', edit)));

  function renderStatus() {
    statusPart.hidden = !app.profile?.name;
    for (const node of options) {
      const chosen = node.dataset.status === app.status;
      node.ariaChecked = String(chosen);
      node.tabIndex = chosen ? 0 : -1;
    }
    setText(explained, CHOICES.find(([id]) => id === app.status)?.[2] ?? '');
    const names = app.status === 'online' ? [] : withoutStatus();
    older.hidden = !names.length;
    setText(older, `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` and ${names.length - 2} more` : ''}: still online there, because their version is too old for this.`);
  }

  function renderCorner() {
    const { server, reach, ...person } = me();
    const known = Boolean(app.profile);
    const own = ownStatus(app.status);
    const status = !known ? 'Not open' : !app.profile.name ? 'Set up your profile' : !reach ? 'Your profile' : reach === 'offline' ? 'Not connected' : own.text;
    // Your pictures come from this device, so they are there without a connection too.
    const whole = { ...app.profile, ...person, server: 'me' };
    $('me-bar').disabled = !known;
    markStatus($('me-bar'), reach === 'offline' ? { online: false } : own);
    // Before the first server or friend, there is nobody to be online for, so the dot is gone.
    if (!known || !reach) $('me-bar').classList.remove('online', 'offline');
    paintFace($('me-avatar').firstChild ?? $('me-avatar').appendChild(el('span', 'me-face')), whole);
    setText($('me-name'), known ? person.name : 'Your account');
    setText($('me-status'), status);
    mine.paint({ ...whole, status: reach === 'offline' ? `${status}${server ? ` · ${server.name}` : ''}` : '' });
    renderStatus();
  }

  return {
    edit,
    /** Closes the corner's card, for a window that belongs in front of it. */
    closeCard() { if (corner.matches(':popover-open')) corner.hidePopover(); },
    render() {
      renderCorner();
      renderEditor();
    },
    /** The saved profile has arrived. What was changed and not saved yet stays. */
    load() {
      fill();
      renderCorner();
      renderEditor();
    },
  };
}
