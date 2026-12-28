import { ONLY_CALLS } from '/shared/protocol.mjs';
import { cleanName, cleanUsername, isServerName, suggestUsername } from '/shared/text.mjs';
import { ask } from './api.mjs';
import { $, button, complain, el, say, setText } from './dom.mjs';
import { hasOddLetters, isNearby } from './links.mjs';
import { accentOf, inkOn, paintFace } from './pictures.mjs';
import { isAdmin, isOwner } from './rights.mjs';

/** The windows over the page. The browser's own <dialog> keeps the focus inside and closes on Escape. */

const dialog = $('dialog');

export function closeDialog() { dialog.close(); }

let ended = null;

/** Shows a window. The promise it returns is fulfilled when the window closes or shows something else. */
export function openDialog(title, ...content) {
  ended?.();
  $('dialog-title').textContent = title;
  $('dialog-body').replaceChildren(...content.filter(Boolean));
  if (!dialog.open) dialog.showModal();
  $('dialog-body').querySelector('[data-first]')?.focus();
  return new Promise((resolve) => { ended = resolve; });
}

$('dialog-close').addEventListener('click', closeDialog);
dialog.addEventListener('mousedown', (event) => { if (event.target === dialog) closeDialog(); });
dialog.addEventListener('close', () => {
  // This event comes a moment later. By then, the next window may be open.
  if (dialog.open) return;
  $('dialog-body').replaceChildren();
  ended?.();
  ended = null;
});

let numbers = 0;

export function field(label, { value = '', help = '', placeholder = '' } = {}) {
  const input = el('input');
  Object.assign(input, { type: 'text', id: `field-${++numbers}`, value, placeholder, autocomplete: 'off', spellcheck: false });
  const title = el('label', '', label);
  title.htmlFor = input.id;
  return { input, nodes: [title, input, el('p', 'field-help', help)] };
}

/**
 * A form with one main button. `submit(leave)` may throw: the message then appears above the button. It calls leave() to
 * close the window, or leave(next) to go on with another one. Someone may have closed this window while `submit` was
 * waiting for a server. Then the window that is open by now stays, and an error is shown beside it.
 */
export function form(nodes, label, submit, ...others) {
  const problem = el('p', 'setting-warning form-error');
  problem.setAttribute('role', 'alert');
  problem.hidden = true;
  const main = el('button', 'button button-primary', label);
  main.type = 'submit';
  const node = el('form', '', ...nodes, problem, el('div', 'dialog-actions', ...others, el('span', 'spacer'), main));
  node.noValidate = true;
  node.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (main.disabled) return;
    main.disabled = true;
    problem.hidden = true;
    try { await submit((next = closeDialog) => { if (node.isConnected) next(); }); } catch (error) {
      if (!node.isConnected) complain(error);
      problem.textContent = error.message;
      problem.hidden = false;
    } finally { main.disabled = false; }
  });
  return node;
}

/** Gives the value, or shows the message in the form when it's null. */
export function need(value, message) {
  if (value === null) throw new Error(message);
  return value;
}

/** Asks before something is lost, so its button is red. `more` are further elements above the buttons. */
export function confirmDialog(title, text, label, action, ...more) {
  askDialog(title, text, label, action, ...more).querySelector('[type="submit"]').className = 'button button-danger';
}

/** Asks before something that takes nothing away. */
export function askDialog(title, text, label, action, ...more) {
  const cancel = button('button button-secondary', 'Cancel', closeDialog);
  cancel.dataset.first = '';
  const node = form([el('p', 'dialog-text', text), ...more], label, async (leave) => { await action(); leave(); }, cancel);
  openDialog(title, node);
  return node;
}

/** A line with a switch: { node, input, text, say(text) }. `change(on)` hears of every click. */
export function makeSwitch(id, label, text, change) {
  const input = Object.assign(el('input', 'switch'), { type: 'checkbox', id });
  input.setAttribute('role', 'switch');
  input.addEventListener('change', () => change(input.checked));
  const summary = el('p', 'setting-summary', text);
  return { input, text, say: (words) => setText(summary, words), node: el('div', 'sheet-row', el('div', 'setting-copy', Object.assign(el('label', 'setting-name', label), { htmlFor: id }), summary), input) };
}

/** For a big window that shouldn't close by accident: its ✕, a click beside it and Escape all lead to `leave()`, which decides. */
export function guard(panel, close, leave) {
  close.addEventListener('click', () => leave());
  panel.addEventListener('mousedown', (event) => { if (event.target === panel) leave(); });
  // The browser lets a page refuse Escape only once in a row, so the key is handled before it gets there.
  panel.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); leave(); } });
}

/** Copies `text`. Where that isn't allowed, `instead` selects it, so people can do it themselves. */
function copyButton(look, label, text, instead) {
  const node = button(`button ${look}`, label, async () => {
    try {
      await navigator.clipboard.writeText(text);
      node.textContent = 'Copied';
      setTimeout(() => { node.textContent = label; }, 2000);
    } catch { instead(); }
  });
  return node;
}

// ---- Links ----

/**
 * Asks before a web address from a message is opened. It shows where the link really leads, as the browser reads it, and
 * not what the message says. In a private chat, people also learn that the site sees more than their friend does.
 * `site` is the name it can be trusted by, or null, and `trust()` does that.
 */
export function linkDialog(href, { privately = false, site = null, trust = null } = {}) {
  const { protocol, host } = new URL(href);
  const start = `${protocol}//`;
  const address = el('p', 'link-address', start, el('strong', '', host), href.slice(start.length + host.length));
  const near = isNearby(href);
  const cancel = button('button button-secondary', 'Cancel', closeDialog);
  cancel.dataset.first = '';
  const always = site && makeSwitch('trust-site', `Trust ${site}`, 'Links to it then open without this question. You can change that in the settings, under Chat', () => {});
  openDialog(near ? 'Open this address?' : 'Open an external website?', form([
    el('p', 'dialog-text', near ? 'This link leads out of CaelisLux, to this PC or to a device in your own network, such as your router. Open it only if you know what it does.'
      : 'This link leads out of CaelisLux, to an external website. Check the address, and open it only if you trust the site.'),
    address,
    hasOddLetters(href) ? el('p', 'setting-warning link-warning', 'The name of this site has special letters. They can look like normal ones, so that a fake site seems real. Above, you see its real name.') : null,
    el('p', 'field-help', privately && !near ? 'It opens in your browser, not through Tor, so the site sees your IP address.' : 'It opens in your browser.'),
    always ? el('div', 'sheet-card', always.node) : null,
  ].filter(Boolean), near ? 'Open address' : 'Open website', () => {
    window.open(href, '_blank', 'noopener,noreferrer');
    closeDialog();
    if (always?.input.checked) trust();
  }, cancel, copyButton('button-secondary', 'Copy address', href, () => getSelection().selectAllChildren(address))));
}

/**
 * Asks before you join the server of an invite in a message. Until then, the app has only read the link: it shows where that leads,
 * and what the host learns about you. `known` is the server if you're on it already, and `join(leave)` does it.
 */
export function joinDialog({ about, addresses }, { known = null, profile, privately = false }, join) {
  const calls = known ? known.only : about?.only === ONLY_CALLS;
  const again = known && !known.declined && known.state !== 'refused'; // it may have a new address
  const name = known?.name ?? about?.name;
  const cancel = button('button button-secondary', 'Cancel', closeDialog);
  cancel.dataset.first = '';
  const you = `${profile.name} (@${profile.username})`;
  openDialog(again ? `Try this link for “${name}”?` : name ? `Join “${name}”?` : 'Join this server?', form([
    el('p', 'dialog-text', calls ? 'It’s only for calls. There are no channels, nobody can write to you there, and it stays out of your list of servers. You find it in the settings, under Servers.'
      : `You join as ${you}. Everyone on the server sees your profile, and when you’re online.`),
    el('span', 'field-label', 'Where it leads'),
    el('div', 'link-address', ...addresses.map((address) => el('div', '', address))),
    el('p', 'field-help', `${calls ? `Its host learns your name, ${you}, and` : 'Its host also learns'} your IP address.${privately ? ' Your private chats go through Tor, but servers are reached directly.' : ''} Join only if you trust the person who sent you this.`),
  ], again ? 'Connect' : 'Join', join, cancel));
}

/** Some buttons of which one is chosen: `options` is [[text, value]]. `onChoose(value)` hears of every change. */
export function choices(label, options, start, onChoose = null) {
  let value = start;
  const row = el('div', 'choice-row');
  row.setAttribute('role', 'radiogroup');
  row.setAttribute('aria-label', label);
  for (const [text, option] of options) {
    const chip = button(`chip-button${option === start ? ' active' : ''}`, text, () => {
      value = option;
      for (const other of row.children) {
        other.classList.toggle('active', other === chip);
        other.setAttribute('aria-checked', String(other === chip));
      }
      onChoose?.(option);
    });
    chip.setAttribute('role', 'radio');
    chip.setAttribute('aria-checked', String(option === start));
    row.append(chip);
  }
  return { nodes: [el('span', 'field-label', label), row], get value() { return value; } };
}

// ---- Invites ----

const describeInvite = ({ expires, max, uses }) => [
  expires ? `Until ${new Date(expires).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}` : 'No end date',
  max === null ? `used ${uses} ${uses === 1 ? 'time' : 'times'}` : `used by ${uses} of ${max}`,
].join(' · ');

/** Your friends, to send them a new link with one click. `share` is { friends(), send(id, text) }. */
function sendToFriends(link, { friends, send }) {
  const list = friends();
  if (!list.length) return null;
  const chips = list.map((friend) => {
    const label = el('span', '', friend.name);
    const face = el('span', 'contact-avatar');
    paintFace(face, friend);
    if (!friend.avatar) Object.assign(face.style, { backgroundColor: accentOf(friend), color: inkOn(accentOf(friend)) });
    const chip = button('chip-button friend-chip', '', async () => {
      chip.disabled = true;
      try {
        await send(friend.id, link);
        chip.classList.add('sent');
        setText(label, chip.ariaLabel = `Sent to ${friend.name}`);
      } catch (error) { chip.disabled = false; complain(error); }
    });
    chip.ariaLabel = `Send it to ${friend.name}`;
    chip.append(face, label);
    return chip;
  });
  return el('div', 'send-friends', el('span', 'field-label', 'Send it to a friend'), el('div', 'choice-row', ...chips));
}

/** Someone who may invite people because of a role sees only their own links here. */
export async function inviteDialog(server, share) {
  const admin = isAdmin(server);
  const days = choices('How long it works', [['1 day', 1], ['7 days', 7], ['30 days', 30], ['No end date', null]], 7);
  const uses = choices('How many people can use it', [['One', 1], ['Ten', 10], ['No limit', null]], null);
  const result = el('div');
  const openInvites = el('div');

  async function showInvites() {
    const { invites } = await ask('invite/list', { server: server.id });
    openInvites.replaceChildren(...invites.length ? [el('section', 'dialog-section', el('h3', '', admin ? 'Open invites' : 'Your open invites'), el('ul', 'manage-list', ...invites.map((invite) => {
      const by = server.members.find((member) => member.id === invite.by)?.name ?? 'someone who left';
      return el('li', 'manage-row', el('div', 'manage-copy', el('span', 'manage-name', invite.by === server.you ? 'Made by you' : `Made by ${by}`), el('span', 'manage-detail', describeInvite(invite))),
        button('button button-danger', 'Remove', async (event) => {
          event.target.disabled = true;
          try { await ask('invite/revoke', { server: server.id, invite: invite.id }); await showInvites(); } catch (error) { say(error.message); event.target.disabled = false; }
        }));
    })))] : []);
  }

  const node = form([el('p', 'dialog-text', server.approval ? `Whoever has the link can ask to join. They come in once ${admin ? 'you' : 'the owner'} or an admin says yes.` : 'Whoever has the link can join, so send it only to people you want here.'), ...days.nodes, ...uses.nodes], 'Make a link', async () => {
    const { link, onlyHere } = await ask('invite', { server: server.id, days: days.value, uses: uses.value });
    const text = el('textarea', 'invite-link');
    Object.assign(text, { readOnly: true, value: link, ariaLabel: 'Invite link' });
    text.addEventListener('focus', () => text.select());
    const copy = copyButton('button-primary', 'Copy link', link, () => text.select());
    result.replaceChildren(el('section', 'dialog-section', el('h3', '', 'Your new link'), text,
      onlyHere ? el('p', 'setting-warning', 'This server only accepts connections from this computer, so the link works only here.') : null,
      el('div', 'dialog-actions', copy), onlyHere ? null : sendToFriends(link, share)));
    copy.focus();
    await showInvites();
  });
  openDialog(`Invite people to ${server.name}`, node, result, openInvites);
  await showInvites().catch(() => {});
}

// ---- Your names, leaving ----

export const NAME_RULE = 'Names have 2 to 32 characters, without @ and invisible ones.';
export const USERNAME_RULE = 'Usernames have 2 to 20 characters: a to z, 0 to 9, and single dots or underscores in between.';

/** The @ is always there, so nobody has to wonder whether it belongs to the username. */
export function usernameInput(id, value = '') {
  const input = Object.assign(el('input'), { type: 'text', id, value, maxLength: 40, autocomplete: 'off', autocapitalize: 'none', spellcheck: false });
  return { input, node: el('div', 'username-input', el('span', '', '@'), input) };
}
export function usernameField(value, help, label = 'Your username') {
  const { input, node } = usernameInput(`field-${++numbers}`, value);
  return { input, nodes: [Object.assign(el('label', '', label), { htmlFor: input.id }), node, el('p', 'field-help', help)], read: () => need(cleanUsername(input.value), USERNAME_RULE) };
}

/** Whether you can delete this server: as its owner while it's online, and on your own PC always. */
export const canDelete = (server) => !server.deleted && (server.hosted || (server.state === 'online' && isOwner(server)));

/** Deletes the server for everyone. Typing its name keeps this from happening by mistake. */
export function deleteServerDialog(server) {
  const name = field('Type the server’s name to confirm', { placeholder: server.name });
  name.input.dataset.first = '';
  confirmDialog(`Delete “${server.name}”?`, `This deletes the server for everyone${server.only ? ', and calls no longer go through it' : ', with all its channels, messages and files'}${server.hosted ? '' : ', and stops the server program'}. This can’t be undone.${server.state === 'online' ? '' : ' It isn’t running now, so its members aren’t told. For them, it stays offline.'}`, 'Delete server', async () => {
    if (!isServerName(name.input.value, server.name)) throw new Error('That isn’t the name of this server.');
    if (server.hosted) await ask('host/delete', { name: server.name });
    else await ask('server/delete', { server: server.id, name: server.name });
    say(`“${server.name}” was deleted.`);
  }, ...name.nodes);
}

/** The owner decides whether people can have a mailbox here. */
export function mailboxesDialog(server) {
  const off = server.mailboxes;
  const change = async () => {
    try { await ask('server/mailboxes', { server: server.id, on: !off }); } catch (error) {
      throw error.code === 'not-understood' ? new Error('The server program is too old for this. Update it to 0.7.0 or later first.') : error;
    }
    say(off ? 'Mailboxes are off.' : 'Mailboxes are on. Members can choose this server in their settings, under Private chats.');
  };
  if (off) confirmDialog('Switch mailboxes off?', 'This deletes all mailboxes on this server. No message gets lost: what waits in them is still on the senders’ devices, and is sent once both friends are online.', 'Switch off', change);
  else askDialog('Offer mailboxes?', 'Members, and people with an invite link, can then have a mailbox here. Their friends leave encrypted messages in it while they’re offline. You can’t read them.', 'Switch on', change,
    el('p', 'dialog-text', 'One mailbox needs up to 50 MB, and all of them together 2 GB at most. Your server has to be reachable from the Internet for this.'));
}

/** Where your friends can leave messages while you're offline. `servers` are those you're a member of, `current` is your mailbox or null. */
export function mailboxDialog(servers, current, { hidden = false } = {}) {
  const status = el('p', 'field-help');
  status.setAttribute('role', 'status');
  const link = field('Another server', { placeholder: 'caelislux://join/…', help: 'Paste an invite link of a server that offers mailboxes. You don’t become a member there.' });
  const buttons = [];
  /** This takes a moment, so nothing else can be clicked meanwhile. */
  const choose = async (wish, done) => {
    for (const other of buttons) other.disabled = true;
    status.textContent = wish.server || wish.link ? 'Getting your mailbox ready through Tor. This can take a minute…' : '';
    try {
      await ask('friends/mailbox', wish);
      if (node.isConnected) closeDialog();
      say(done);
    } finally {
      status.textContent = '';
      for (const other of buttons) other.disabled = false;
    }
  };
  const tell = (error) => { if (node.isConnected) status.textContent = error.message; else complain(error); };
  const READY = `Your mailbox is ready. Your friends’ apps learn about it when you’re both online${hidden ? ', and that has to wait until you stop looking offline' : ''}.`;
  const list = servers.filter((server) => server.mailboxes || server.id === current?.server);
  const rows = list.map((server) => {
    const used = server.id === current?.server;
    const use = button('button button-secondary', used ? 'In use' : 'Use this one', () => choose({ server: server.id }, READY).catch(tell));
    use.disabled = used;
    if (!used) buttons.push(use);
    return el('li', 'manage-row', el('div', 'manage-copy', el('span', 'manage-name', server.name), el('span', 'manage-detail', 'One of your servers')), use);
  });
  const none = current && button('button button-danger', 'Use no mailbox', () => choose({}, 'You have no mailbox any more.').catch(tell));
  if (none) buttons.push(none);
  const node = form(link.nodes, 'Use this server', () => { if (!link.input.value.trim()) throw new Error('Paste an invite link first.'); return choose({ link: link.input.value }, READY); }, ...none ? [none] : []);
  buttons.push(link.input);
  openDialog('Your mailbox', el('p', 'dialog-text', 'Choose a server that is always on. Friends reach it through Tor, so its host doesn’t see who they are.'),
    rows.length ? el('ul', 'manage-list', ...rows) : el('p', 'dialog-text', 'None of your servers offers mailboxes yet. The owner of a server can switch them on: click the three dots beside its name.'), status, node);
}

/** You're about to look offline, but nothing from friends would arrive meanwhile. `choose()` leads to the mailboxes. */
export function hideDialog(hide, choose) {
  const other = button('button button-secondary', 'Choose a mailbox', choose);
  other.dataset.first = '';
  openDialog('Look offline without a mailbox?', form([
    el('p', 'dialog-text', 'Friends can’t reach you while you look offline, so what they write waits on their devices until you stop. With a mailbox on a server, you get it right away.'),
    el('p', 'dialog-text', 'Choose the mailbox first. Your friends’ apps have to hear about it before you look offline.')],
  'Look offline', async (leave) => { await hide(); leave(); }, other));
}

/** Friends need to see a name, so it comes first. `submit(name)` goes on from there; what it throws appears in the window. */
export function nameFirstDialog(submit) {
  const name = field('Your name', { placeholder: 'For example: Mira', help: 'Your friends see it. You can change it at any time.' });
  name.input.dataset.first = '';
  openDialog('Choose your name', form(name.nodes, 'Continue', () => submit(need(cleanName(name.input.value), NAME_RULE))));
}

/** Asks for what your profile needs before you join a server. `submit({ name, username })` closes the window; what it throws appears in it. */
export function introductionDialog(profile, submit, label = 'Save and join') {
  const name = profile.name ? null : field('Your name', { placeholder: 'For example: Mira', help: 'Everyone on your servers sees it. You can change it at any time.' });
  const username = usernameField(profile.username ?? suggestUsername(profile.name), 'It tells you apart from others with the same name. You can change it at any time.');
  (name ?? username).input.dataset.first = '';
  if (name) {
    // The username follows the name until you type one yourself.
    let typed = Boolean(profile.username);
    username.input.addEventListener('input', () => { typed = username.input.value !== ''; });
    name.input.addEventListener('input', () => { if (!typed) username.input.value = suggestUsername(name.input.value); });
  }
  openDialog(name ? 'Choose your name' : 'Choose your username', form([...name?.nodes ?? [], ...username.nodes], label, () =>
    submit({ ...name && { name: need(cleanName(name.input.value), NAME_RULE) }, username: username.read() })));
}

/**
 * Asks for a username on one server, when you have none yet, or when the server is too old to add a number to one that is
 * taken. `taken` is the one in your profile then, and `elsewhere` says that you're on other servers too.
 */
export function usernameDialog({ taken = null, elsewhere = false, suggestion = '', label, submit }) {
  const username = usernameField(taken ?? suggestion, `It tells you apart from others with the same name. ${taken ? 'You can’t change it on this server until its host updates it, so choose one you like.' : 'You can change it at any time.'}`);
  username.input.dataset.first = '';
  const text = taken ? el('p', 'dialog-text', `Someone on this server already has “@${taken}”, or one that looks almost the same. Choose another one for this server.${elsewhere ? ` On your other servers, you stay @${taken}.` : ''}`) : null;
  openDialog(taken ? 'Your username is taken there' : 'Choose your username', form([text, ...username.nodes].filter(Boolean), label, (leave) => submit(username.read(), leave)));
}

/** The owner can't leave, and without a connection nobody can: then the server only goes from the list. */
export const canLeave = (server) => server.state === 'online' && !isOwner(server);

export function leaveDialog(server) {
  const calls = server.only && canLeave(server);
  if (calls) return confirmDialog(`Leave “${server.name}”?`, 'Calls no longer go through it. To come back, you need a new invite.', 'Leave', () => ask('leave', { server: server.id }));
  if (server.state === 'waiting') confirmDialog('Take back your request?', `“${server.name}” goes from your list. To ask again, you need an invite link.`, 'Take back', () => ask('forget', { server: server.id }));
  else if (server.declined) confirmDialog(`Remove “${server.name}” from your list?`, 'To ask again, you need an invite link.', 'Remove', () => ask('forget', { server: server.id }));
  else if (server.deleted) confirmDialog(`Remove “${server.name}” from your list?`, 'The owner deleted this server, so there is nothing left on it.', 'Remove', () => ask('forget', { server: server.id }));
  else if (canLeave(server)) confirmDialog(`Leave “${server.name}”?`, 'Your messages stay there under your name. To come back, you need a new invite.', 'Leave', () => ask('leave', { server: server.id }));
  else confirmDialog(`Remove “${server.name}” from your list?`, 'You stay a member, but CaelisLux no longer connects to it. To see it again, you need an invite link.', 'Remove', () => ask('forget', { server: server.id }));
}
