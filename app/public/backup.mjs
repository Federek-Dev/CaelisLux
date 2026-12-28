import { describeSize } from '/shared/files.mjs';
import { ask, makeBackup, openBackup } from './api.mjs';
import { closeDialog, field, form, openDialog } from './dialogs.mjs';
import { $, button, clock, dayName, el, say, setText } from './dom.mjs';

/**
 * The windows for making a backup and for restoring one. The work is done by lib/backup.mjs. `servers` are yours, and
 * `isNew()` tells whether the present account is still empty.
 */

const TYPE = '.caelisbackup';
const LEAST = 10; // like LEAST_PASSWORD in node/backup.mjs
const DAY = 24 * 60 * 60 * 1000;
const OLD = 90 * DAY; // then it's time for a new one
const RESTORED = '#restored';

const moment = (time) => `${dayName(time)}, ${clock(time)}`;
const count = (number, one, more) => `${number} ${number === 1 ? one : more}`;

export function createBackupPage({ app, servers, isNew }) {
  function password(label, help = '') {
    const made = field(label, { help });
    Object.assign(made.input, { type: 'password', autocomplete: 'new-password', maxLength: 200 });
    return made;
  }

  /** Shows how far something is. Closing the window ends it. Resolves to the result, or to null when it was cancelled. */
  async function follow(title, text, work) {
    const stop = new AbortController();
    const bar = Object.assign(el('progress', 'backup-progress'), { max: 1 });
    bar.ariaLabel = title;
    const cancel = button('button button-secondary', 'Cancel', closeDialog);
    let done = false;
    void openDialog(title, el('p', 'dialog-text', text), bar, el('div', 'dialog-actions', el('span', 'spacer'), cancel)).then(() => { if (!done) stop.abort(); });
    try { return await work({ signal: stop.signal, onProgress: (now, all) => { bar.max = Math.max(all, 1); bar.value = now; } }); } catch (error) {
      if (stop.signal.aborted) { say('Cancelled. Nothing was changed.'); return null; }
      throw error;
    } finally { done = true; }
  }

  // ---- Making one ----

  async function make(problem = null) {
    const { server: size } = await ask('backup/ask');
    const hosted = [...servers.values()].find((server) => server.hosted);
    const first = password('Password', 'At least 10 characters. Keep it in a password manager, or write it down. Nobody can reset it.');
    const second = password('The same password again');
    first.input.dataset.first = '';
    const suggest = button('text-button', 'Suggest one', async () => {
      const { password: words } = await ask('backup/password');
      for (const { input } of [first, second]) Object.assign(input, { type: 'text', value: words });
      first.input.select();
    });
    const withServer = Object.assign(el('input'), { type: 'checkbox', checked: true });
    const node = form([
      el('p', 'dialog-text', 'A backup is one file with your account, your friends, your private chats and your themes. With it, everything comes back on a new PC.'),
      el('div', 'label-row', first.nodes[0], suggest), ...first.nodes.slice(1), ...second.nodes,
      size === null ? null : el('label', 'dialog-check', withServer, el('span', '', `Include your server “${hosted?.name ?? ''}” with its messages and files (${describeSize(size)})`)),
      problem && Object.assign(el('p', 'setting-warning form-error', problem), { role: 'alert' }),
    ].filter(Boolean), 'Make a backup', () => {
      const words = first.input.value;
      if (Array.from(words).length < LEAST) throw new Error(`Choose a password with at least ${LEAST} characters.`);
      if (words !== second.input.value) throw new Error('The two passwords are different.');
      void run(words, size !== null && withServer.checked);
    }, button('button button-secondary', 'Cancel', closeDialog));
    void openDialog('Make a backup', node);
  }

  async function run(words, server) {
    let made;
    try { made = await follow('Making the backup', 'You can go on once it’s finished. Closing this window cancels it.', (options) => makeBackup({ password: words, server }, options)); } catch (error) { return make(error.message); }
    if (!made) return null;
    const ready = button('button button-primary', 'Done', closeDialog);
    ready.dataset.first = '';
    return openDialog('Your backup is ready', el('p', 'dialog-text', 'It’s in your downloads, in the folder CaelisLux:'), el('p', 'link-address', made.name),
      el('ul', 'host-facts',
        el('li', '', 'Copy it to another place, such as a USB stick. If it’s only on this PC, it’s lost together with it.'),
        el('li', '', 'Whoever has this file and its password can open your account. Keep both to yourself.'),
        el('li', '', 'What you write from now on isn’t in it. Make a new one from time to time.')),
      el('div', 'dialog-actions', button('button button-secondary', 'Show in folder', () => { ask('file/show', { saved: made.saved }).catch((error) => say(error.message)); }), el('span', 'spacer'), ready));
  }

  // ---- Restoring one ----

  function restore(problem = null, file = null) {
    const words = password('Password of the backup');
    words.input.autocomplete = 'off';
    const picker = Object.assign(el('input'), { type: 'file', accept: TYPE, hidden: true });
    const name = el('span', 'backup-file', file?.name ?? 'No file chosen');
    const choose = button('button button-secondary', 'Choose a file', () => picker.click());
    (file ? words.input : choose).dataset.first = '';
    picker.addEventListener('change', () => {
      file = picker.files[0] ?? file;
      setText(name, file?.name ?? 'No file chosen');
      if (file) words.input.focus();
    });
    void openDialog('Restore a backup', form([
      el('p', 'dialog-text', `Choose the file of your backup. Its name ends with ${TYPE}.`),
      el('div', 'backup-choice', choose, name, picker),
      ...words.nodes,
      el('p', 'field-help', 'Use only backups that you’ve made yourself. Whoever made one can open the account in it.'),
      problem && Object.assign(el('p', 'setting-warning form-error', problem), { role: 'alert' }),
    ].filter(Boolean), 'Open the backup', () => {
      if (!file) throw new Error('Choose the file of your backup first.');
      if (!words.input.value) throw new Error('Enter the password of the backup.');
      void read(file, words.input.value);
    }, button('button button-secondary', 'Cancel', closeDialog)));
  }

  async function read(file, words) {
    let found;
    try { found = await follow('Opening the backup', 'Everything in it is checked first. Nothing is replaced yet.', (options) => openBackup(file, words, options)); } catch (error) { return restore(error.message, file); }
    if (!found) return null;
    const { made, name, servers: places, friends, server } = found;
    let accepted = false;
    const node = form([
      el('div', 'backup-found', el('strong', '', name || 'An account without a name'), el('span', '', `Made: ${moment(made)}`), el('span', '', `${count(friends, 'friend', 'friends')} · ${count(places, 'server', 'servers')}`),
        server ? el('span', '', 'With the server that ran on that PC') : null),
      isNew() ? null : el('p', 'dialog-text', `It takes the place of the account that is here now${app.profile?.name ? ` (${app.profile.name})` : ''}. That one isn’t deleted. It’s kept in %APPDATA%\\CaelisLux, in a folder that starts with “before-restore”.`),
      el('ul', 'host-facts',
        el('li', '', 'Use your account on one PC only. If CaelisLux still runs on another one with this account, close it there and don’t open it again.'),
        el('li', '', 'What you wrote or received after this backup isn’t in it.')),
    ].filter(Boolean), 'Restore', async () => {
      accepted = true;
      await ask('restore/finish');
      // Everything on this page belonged to the other account.
      location.hash = RESTORED;
      location.reload();
      await new Promise(() => {}); // until the page is gone
    }, button('button button-secondary', 'Cancel', closeDialog));
    await openDialog('Is this the right backup?', node);
    if (!accepted) ask('restore/cancel').catch(() => {});
    return null;
  }

  /** After the page was loaded again with the account from the backup. */
  function welcome() {
    if (location.hash !== RESTORED) return;
    history.replaceState(null, '', location.pathname);
    if (app.problem) return;
    const fine = button('button button-primary', 'Done', closeDialog);
    fine.dataset.first = '';
    void openDialog('Everything is back', el('p', 'dialog-text', `Welcome back${app.profile?.name ? `, ${app.profile.name}` : ''}. Your servers and friends connect by themselves in a moment.`),
      el('p', 'dialog-text', 'If you use mailboxes: they work again with each friend once you’ve both been online at the same time. Until then, messages wait on your devices.'),
      el('div', 'dialog-actions', el('span', 'spacer'), fine));
  }

  // ---- The settings and the hint on the home page ----

  const start = (work) => () => { Promise.resolve(work()).catch((error) => say(error.message)); };
  $('backup-make').addEventListener('click', start(() => { $('settings-panel').close(); return make(); }));
  $('backup-restore').addEventListener('click', () => { $('settings-panel').close(); restore(); });
  for (const id of ['lobby-restore-button', 'problem-restore']) $(id).addEventListener('click', () => restore());

  return {
    make: start(make),
    welcome,
    renderSettings() {
      $('backup-setting').hidden = $('restore-setting').hidden = !app.backup;
      const at = app.backup?.at;
      setText($('backup-note'), at ? `Last backup: ${moment(at)}` : 'You haven’t made one yet.');
    },
    /** What the home page says about it, or null. */
    hint() {
      if (!app.backup || !app.backupHint) return null;
      const { at } = app.backup;
      if (at && Date.now() - at < OLD) return null;
      return at ? { title: 'Time for a new backup', text: `Your last one is from ${dayName(at)}. If this PC breaks, everything after that is gone.` }
        : { title: 'Make a backup', text: 'If this PC breaks or gets lost, your account, your friends and your chats are gone with it. A backup brings them back.' };
    },
  };
}
