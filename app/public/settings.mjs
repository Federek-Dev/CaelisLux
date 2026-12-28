import { ask } from './api.mjs';
import { canDelete, deleteServerDialog, leaveDialog } from './dialogs.mjs';
import { $, button, complain, el, makeTabs, say, setText, sync } from './dom.mjs';
import { describeMute, isMuted } from './muting.mjs';
import { isListed } from './rights.mjs';
import { paintServer, serverFace } from './server-picture.mjs';
import { play, setSounds } from './sounds.mjs';

const SWITCHES = ['sounds', 'typing', 'clean', 'requests', 'updates', 'autoUpdate'];

/**
 * The settings: categories on the left as in Caelis, and the chosen one beside them.
 * A new category needs a tab and a section in index.html, tab-<name> and settings-<name>.
 */
export function createSettings({ app, servers, openServer, rename, roles, join, host, renderFriends, renderLook, renderBackup, renderTrusted, renderUpdates, voice, shortcuts }) {
  const panel = $('settings-panel');
  const { tabs, choose } = makeTabs($('settings-nav'));

  function describe(entry) {
    const me = entry.members.find((member) => member.id === entry.you);
    return [me && `You are ${me.name}`, roles[me?.role], entry.deleted ? 'Deleted' : entry.state === 'waiting' ? 'Waiting to be let in' : entry.state === 'online' ? 'Online' : 'Not connected', isMuted(entry) && describeMute(entry)].filter(Boolean).join(' · ');
  }

  function render() {
    if (!panel.open) return;
    for (const name of SWITCHES) $(`${name}-toggle`).checked = app[name];
    $('background-toggle').checked = app.background;
    setText($('app-version'), app.version);
    renderFriends();
    renderLook();
    renderBackup();
    renderTrusted();
    renderUpdates();
    voice.render();
    shortcuts.render();
    $('settings-no-servers').hidden = servers.size > 0;
    $('settings-host').hidden = !host.possible();
    const all = [...servers.values()];
    $('settings-calls').hidden = all.every(isListed);
    renderServers($('settings-server-list'), all.filter(isListed));
    renderServers($('settings-call-list'), all.filter((entry) => !isListed(entry)));
  }

  function renderServers(list, entries) {
    sync(list, entries, {
      key: (entry) => entry.id,
      make: ({ id }) => el('li', 'manage-row',
        serverFace(),
        el('div', 'manage-copy', el('span', 'manage-name'), el('span', 'manage-detail')),
        el('div', 'manage-buttons', button('button button-secondary', '', () => (isListed(servers.get(id)) ? rename : openServer)(servers.get(id))), button('button button-danger', '', () => leaveDialog(servers.get(id))), button('button button-secondary', 'Manage', () => { panel.close(); host.manage(); }), button('button button-danger', 'Delete', () => deleteServerDialog(servers.get(id))))),
      update(node, entry) {
        const [rename, leave, manage, remove] = node.lastChild.children;
        const online = entry.state === 'online';
        paintServer(node.firstChild, entry);
        setText(node.querySelector('.manage-name'), entry.name);
        setText(node.querySelector('.manage-detail'), describe(entry));
        const calls = !isListed(entry); // no menu on the left leads to its settings
        setText(rename, calls ? 'Settings' : 'Change my name');
        rename.hidden = calls ? entry.deleted || entry.state === 'waiting' : !online;
        manage.hidden = !entry.hosted || entry.deleted;
        leave.hidden = !manage.hidden; // it can be stopped or deleted instead
        setText(leave, online && entry.members.find((member) => member.id === entry.you)?.role !== 'owner' ? 'Leave' : 'Remove');
        remove.hidden = !canDelete(entry);
        remove.ariaLabel = `Delete ${entry.name}`;
        rename.ariaLabel = calls ? `Settings of ${entry.name}` : `Change your name on ${entry.name}`;
        leave.ariaLabel = `${leave.textContent} ${entry.name}`;
      },
    });
  }

  function pointAt(node) {
    const setting = node.closest('.setting');
    setting.scrollIntoView({ block: 'nearest' });
    node.focus();
    setting.classList.add('pointed');
    setting.addEventListener('animationend', () => setting.classList.remove('pointed'), { once: true });
  }

  for (const name of SWITCHES) {
    const apply = (on) => {
      app[name] = on;
      if (name === 'sounds') setSounds(on);
      $(`${name}-toggle`).checked = on;
      renderUpdates();
    };
    $(`${name}-toggle`).addEventListener('change', async ({ target }) => {
      const on = target.checked;
      apply(on);
      try { await ask('settings', { [name]: on }); } catch (error) { apply(!on); say(error.message); }
    });
  }
  // Only in the window of the desktop app: what happens without it. Windows itself knows whether it starts CaelisLux.
  const desktop = document.body.classList.contains('desktop-app');
  $('tab-app').hidden = !desktop;
  /** Tells whether CaelisLux starts with Windows now, or null where that isn't possible. */
  async function askStartup(on = null) {
    try {
      const { on: now } = await ask('startup', { on });
      $('startup-setting').hidden = now === null;
      $('startup-toggle').checked = now === true;
      if (on !== null && now !== on) complain('Windows didn’t accept this change.');
      return now;
    } catch (error) { complain(error); return null; }
  }
  $('startup-toggle').addEventListener('change', ({ target }) => { void askStartup(target.checked); });
  /** Whether the app goes on without its window. Tells if that could be saved. */
  async function setBackground(on) {
    try { await ask('settings', { background: on }); } catch (error) { say(error.message); $('background-toggle').checked = app.background; return false; }
    $('background-toggle').checked = app.background = on;
    return true;
  }
  $('background-toggle').addEventListener('change', ({ target }) => { void setBackground(target.checked); });
  $('preview-message').addEventListener('click', () => play('message', { force: true }));
  $('preview-join').addEventListener('click', () => play('join', { force: true }));
  $('preview-ringing').addEventListener('click', () => play('ringing', { force: true }));
  $('preview-connected').addEventListener('click', () => play('connected', { force: true }));
  $('settings-join').addEventListener('click', () => { panel.close(); join(); });
  $('settings-host').addEventListener('click', () => { panel.close(); host.create(); });
  $('settings-close').addEventListener('click', () => panel.close());
  panel.addEventListener('mousedown', (event) => { if (event.target === panel) panel.close(); });

  return {
    render,
    ...desktop && { setBackground, askStartup },
    /** Opens the settings, with 'servers' for example at that category. */
    /** `point` is the ID of a switch that someone was sent to. */
    open(category = 'chat', { point = null } = {}) {
      if (!panel.open) panel.showModal();
      if (desktop) void askStartup();
      if (category === 'voice') void voice.listDevices();
      choose($(`tab-${category}`), { focus: true });
      render();
      if (point) pointAt($(point));
    },
  };
}
