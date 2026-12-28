import { UPLOADS } from '/shared/screen.mjs';
import { LIMITS, cleanName, cleanServerName, cleanUsername } from '/shared/text.mjs';
import { compareVersions } from '/shared/version.mjs';
import { ask } from './api.mjs';
import { NAME_RULE, USERNAME_RULE, askDialog, canDelete, canLeave, confirmDialog, deleteServerDialog, field, guard, leaveDialog, mailboxesDialog, makeSwitch, need, usernameField } from './dialogs.mjs';
import { $, button, el, icon, makeTabs, setText, sync, when } from './dom.mjs';
import { MUTES, describeMute, isMuted, mute, unmute } from './muting.mjs';
import { fullName, showNumber } from './names.mjs';
import { isOwner, runs } from './rights.mjs';
import { paintFace } from './pictures.mjs';
import { describePowers, dot } from './roles.mjs';
import { chooseServerPicture, paintServer, removeServerPicture, serverFace } from './server-picture.mjs';

/**
 * The window behind the "…" next to the name of a server. The owner and admins run the server here, and everyone finds what
 * they set only for themselves, and which version the server has. Names are saved with the button at the bottom, and everything else works at once.
 */

const TABS = ['overview', 'people', 'joining', 'roles', 'bans', 'yours'];
const count = (number, one, more) => (number === 1 ? `1 ${one}` : `${number} ${more}`);
/** Whether you're in: it isn't deleted, and you aren't waiting for an answer. */
const isIn = (server) => !server.deleted && !server.declined && server.state !== 'waiting';

/**
 * `servers` are those in the list, each always in its newest state. `usual()` gives what counts on all servers:
 * { version, username, typing, requests }. The others do something with one server: `invite`, `manage` (the one on this PC), `roles`,
 * `createChannel`, `createCategory`, and `openPerson(server, member)`.
 */
export function createServerPanel({ servers, usual, invite, manage, roles, createChannel, createCategory, openPerson }) {
  const panel = $('server-panel');
  const { tabs, choose } = makeTabs($('server-tabs'));
  const tabOf = (name) => tabs[TABS.indexOf(name)];
  let shown = null; // the ID of the server
  const wishes = new Map(); // 'title', 'name' or 'username' -> what was typed and not saved yet
  const sent = new Set(); // those that are saved. Their wishes stay until the news of them is here
  let busy = false;
  let lists = {}; // what only the server knows: { waiting, banned }, each a list or not there yet
  let marks = {}; // for which state they were asked for

  // ---- What is in the window ----

  /** A line with a name, a text and buttons: { node, say(text) }. */
  function makeLine(title, text, ...buttons) {
    const summary = el('p', 'setting-summary', text);
    return { say: (words) => setText(summary, words), node: el('div', 'sheet-row', el('div', 'setting-copy', el('span', 'setting-name', title), summary), el('div', 'sheet-buttons', ...buttons)) };
  }
  const card = (...rows) => el('div', 'sheet-card', ...rows);
  const now = () => servers.get(shown);

  const about = el('p', 'field-help sheet-lead');
  const title = field('Server name');
  const removePicture = button('button button-secondary', 'Remove', () => act(() => removeServerPicture(now())));
  removePicture.ariaLabel = 'Remove the server’s picture';
  const choosePicture = button('button button-secondary', 'Choose picture', () => chooseServerPicture(now()));
  const picture = makeLine('Server picture', '', removePicture, choosePicture);
  const face = serverFace();
  picture.node.prepend(face);
  const here = makeLine('On this PC', 'Let friends in, stop your server or start it', button('button button-secondary', 'Manage', () => manage()));
  const newCategory = button('button button-secondary', 'Create category', () => leave((server) => createCategory(server)));
  const channels = makeLine('Channels', 'Or right-click an empty space in the list', button('button button-secondary', 'Create channel', () => leave((server) => createChannel(server))), newCategory);
  const mail = makeSwitch('server-mailboxes', 'Mailboxes', 'Members can have a mailbox here. Their friends leave encrypted messages in it while they’re offline', () => { render(); mailboxesDialog(now()); });
  const calls = makeSwitch('server-calls', 'Private calls', 'Friends who are both members can call each other through this server. That uses its Internet line, and nobody here can listen in', (on) => act(() => ask('server/calls', { server: shown, on })));
  const uploads = el('select', 'sheet-select');
  uploads.id = 'server-upload';
  uploads.append(...[null, ...UPLOADS].map((limit) => Object.assign(el('option', '', limit === null ? 'No limit' : `${limit} Mbit/s`), { value: limit ?? '' })));
  uploads.addEventListener('change', () => {
    const limit = Number(uploads.value) || null; // act() draws what the server says until it knows about this
    return act(() => ask('server/upload', { server: shown, limit }));
  });
  const upload = makeLine('Upload for shared screens', 'How much of its Internet line this server may use for them. With less, the pictures get coarser', uploads);
  uploads.ariaLabel = 'Upload for shared screens';
  // What the server is for. That can only change while nobody else is on it, so nobody has something else than they've agreed to.
  const kind = makeSwitch('server-only', 'Only for calls', '', (on) => { render(); (on ? makeForCalls : makeForAll)(); });
  const [pictureCard, more] = [card(picture.node), card(here.node, channels.node, mail.node, calls.node, upload.node, kind.node)];
  const makeVersion = (label) => {
    const [line, badge] = [makeLine(label, ''), el('span', 'version-badge')];
    line.node.append(badge);
    return { node: line.node, show(version, text, old = false) {
      line.say(text);
      line.node.dataset.old = old ? 'yes' : '';
      badge.hidden = !version;
      setText(badge, version ?? '');
    } };
  };
  const [theirVersion, yourVersion] = [makeVersion('This server'), makeVersion('Your app')];
  const versions = card(el('h4', '', 'Version'), theirVersion.node, yourVersion.node);
  $('server-overview').append(about, ...title.nodes, pictureCard, more, versions);

  const people = el('ul', 'sheet-card sheet-links');
  $('server-people').append(el('p', 'field-help sheet-lead', 'Only you see who is here. The others see themselves and you, but not when you’re online.'), people);

  const inviting = makeLine('Invite people', 'Make a link and send it to people you want here', button('button button-primary', 'Invite people', () => invite(now())));
  const approval = makeSwitch('server-approval', 'Let people in one by one', 'Whoever uses an invite link waits until you or an admin says yes. Until then, they only see the name of this server and how many people are on it', (on) => act(() => ask('server/approval', { server: shown, on })));
  const applicants = el('ul', 'sheet-card sheet-list');
  const [applicantsTitle, nobodyWaits] = [el('h4', '', 'Waiting to join'), el('p', 'field-help', 'Nobody is waiting right now.')];
  $('server-joining').append(card(inviting.node, approval.node), applicantsTitle, applicants, nobodyWaits);

  const roleList = el('ul', 'sheet-card sheet-links');
  const roleHelp = el('p', 'field-help sheet-lead');
  $('server-roles').append(roleHelp, roleList, button('button button-secondary', 'Manage roles', () => leave((server) => roles(server))));

  const banned = el('ul', 'sheet-card sheet-list');
  const banHelp = el('p', 'field-help sheet-lead');
  $('server-bans').append(banHelp, banned);

  const yours = el('p', 'field-help sheet-lead', 'What you choose here counts only for this server.');
  const name = field('Your name on this server');
  const username = usernameField('', '', 'Your username on this server');
  const names = el('div', '', ...name.nodes, ...username.nodes);
  const usernameParts = username.nodes;
  const quiet = makeSwitch('server-quiet', 'Mute this server', '', (on) => act(() => (on ? mute(now(), null) : unmute(now()))));
  const times = el('div', 'choice-row sheet-times', ...MUTES.map(([label, duration]) => button('chip-button', label, () => act(() => mute(now(), duration)))));
  times.setAttribute('role', 'group');
  times.setAttribute('aria-label', 'How long');
  const setPrivacy = (what) => (on) => act(() => ask('server/privacy', { server: shown, [what]: on }));
  const typing = makeSwitch('server-typing', 'Show when I’m typing', 'When this is off, you don’t see it from others here either', setPrivacy('typing'));
  const requests = makeSwitch('server-requests', 'Let members ask to be my friend', 'When this is off, requests from this server are declined', setPrivacy('requests'));
  const chatting = el('div', '', card(el('h4', '', 'Notifications'), quiet.node, times), card(el('h4', '', 'Privacy'), typing.node, requests.node), el('p', 'field-help', 'To look offline everywhere, click your name at the bottom left.'));
  $('server-yours').append(yours, names, chatting);

  const status = el('p', 'place-status');
  status.setAttribute('role', 'status');
  const cancel = button('button button-secondary', 'Close', () => { wishes.clear(); panel.close(); });
  const saveButton = button('button button-primary', 'Save', () => save());
  $('server-footer').append(status, cancel, saveButton);

  // ---- What is saved, and what was changed ----

  const FIELDS = { title: { tab: 'overview', input: title.input }, name: { tab: 'yours', input: name.input }, username: { tab: 'yours', input: username.input } };
  const meOn = (server) => server.members.find(({ id }) => id === server.you);
  const saved = (server) => ({ title: server.name, name: meOn(server)?.name ?? '', username: meOn(server)?.username ?? '' });
  const unsaved = () => [...wishes.keys()].filter((what) => !sent.has(what));
  let note = { text: '', problem: false }; // what the last click led to
  function tell(text, problem = false) {
    note = { text, problem };
    render();
  }
  function set(what, text) {
    wishes.set(what, text);
    sent.delete(what);
    tell('');
    render();
  }
  /** Does something at once. If that doesn't work, the reason stands at the bottom, and the window shows what still counts. */
  async function act(work) {
    const id = shown;
    tell('');
    try { await work(); } catch (error) {
      if (shown !== id) return;
      tell(error.message, true);
      render();
    }
  }

  const makeForCalls = () => confirmDialog(`Make “${now().name}” only for calls?`, 'This deletes its channels and messages, roles, picture and invite links. Friends you invite then find no channels there, and it moves from your list on the left into the settings, under Servers.', 'Only for calls',
    () => ask('server/only', { server: shown, on: true }));
  const makeForAll = () => askDialog(`Give “${now().name}” channels?`, 'It becomes an ordinary server with a text channel and a voice channel, and is in the list on the left again. Its invite links stop working, because they say that it’s only for calls.', 'Add channels', () => ask('server/only', { server: shown, on: false }));

  // ---- Lists that only the server has ----

  async function load(what) {
    const id = shown;
    try {
      const answer = await ask(what === 'waiting' ? 'waiting/list' : 'ban/list', { server: id });
      if (shown !== id) return; // another server by now
      lists[what] = answer[what];
    } catch (error) {
      if (shown !== id) return;
      tell(error.message, true);
    }
    render();
  }
  /** Someone in such a list, with what you can do. Their buttons rest until the server has answered. */
  function entry(what, person, detail, ...actions) {
    const buttons = actions.map(([label, look, work]) => button(`button ${look}`, label, () => {
      for (const one of buttons) one.disabled = true;
      void act(async () => { await work(); await load(what); }).finally(() => { for (const one of buttons) one.disabled = false; });
    }));
    return el('li', 'sheet-row', el('div', 'setting-copy', el('span', 'setting-name', fullName(person)), el('p', 'setting-summary', detail)), el('div', 'sheet-buttons', ...buttons));
  }
  const withNumber = (number, text) => `${number ? `ID ${showNumber(number)} · ` : ''}${text}`;

  function drawWaiting(server) {
    const list = lists.waiting ?? [];
    applicants.hidden = !list.length;
    applicantsTitle.hidden = !list.length && !server.approval;
    nobodyWaits.hidden = applicantsTitle.hidden || Boolean(list.length) || !lists.waiting;
    const nameOf = (id) => server.members.find((member) => member.id === id)?.name ?? 'someone who left';
    sync(applicants, list, { key: ({ id }) => id, make: (one) => entry('waiting', one, withNumber(one.number, `Invited by ${nameOf(one.by)} · ${when(one.at)}`),
      ['Decline', 'button-secondary', () => decline(one)],
      ['Let in', 'button-primary', async () => { await ask('waiting/admit', { server: shown, request: one.id }); tell(`${one.name} can come in.`); }]) });
  }
  function decline(one) {
    const ban = Object.assign(el('input'), { type: 'checkbox' });
    const id = shown;
    confirmDialog(`Decline ${fullName(one)}?`, 'They’ll see that their request was declined.', 'Decline', async () => {
      await ask('waiting/decline', { server: id, request: one.id, ban: ban.checked });
      if (shown === id) for (const what of ['waiting', 'banned']) void load(what);
    }, el('label', 'dialog-check', ban, el('span', '', 'Also ban them, so they can’t ask again')));
  }
  function drawBanned(server) {
    const list = lists.banned ?? [];
    banned.hidden = !list.length;
    setText(banHelp, !lists.banned ? '' : list.length ? 'Without the ban, they can join again with an invite link.' : `Nobody is banned. To ban someone, click them ${server.only ? 'under People' : 'in the list of members'}.`);
    sync(banned, list, { key: ({ id }) => id, make: (one) => entry('banned', one, withNumber(one.number, `Since ${new Date(one.at).toLocaleDateString([], { dateStyle: 'medium' })}`),
      ['Lift ban', 'button-secondary', () => ask('ban/lift', { server: shown, member: one.id })]) });
  }

  // ---- Drawing it ----

  function describe(server, me) {
    if (server.deleted) return 'The owner deleted this server, with all its messages and files.';
    if (server.state === 'waiting') return 'You’ve asked to join. The owner or an admin has to let you in.';
    if (server.declined) return 'The owner or an admin declined your request to join.';
    if (!me) return 'CaelisLux couldn’t connect to this server since you started it.';
    if (server.only && !isOwner(server)) return `This server belongs to ${ownerOf(server)}. It’s only for calls: there are no channels, and nobody can write to you here.`;
    const mine = `This is your server${server.only ? ' for calls' : ''}.`;
    if (server.hosted) return `${mine} It runs on this PC.`;
    if (isOwner(server)) return `${mine} ${server.state === 'online' ? 'The program on the host’s computer keeps it running.' : 'You can delete it once it’s online again.'}`;
    return `This server belongs to ${ownerOf(server)}.`;
  }
  const ownerOf = (server) => server.members.find(({ role }) => role === 'owner')?.name ?? 'someone who left';

  function drawOverview(server, me, online) {
    const lead = isIn(server) && runs(server);
    setText(about, describe(server, me));
    for (const node of title.nodes) node.hidden = !lead;
    pictureCard.hidden = !lead || server.only;
    picture.say(server.pictures ? 'Any picture or GIF. Everyone sees it' : 'The server program is too old for this. Update it to 0.11.0 or later first');
    choosePicture.hidden = !server.pictures;
    removePicture.hidden = !server.pictures || !server.picture;
    choosePicture.disabled = removePicture.disabled = !online;
    here.node.hidden = !server.hosted || !isIn(server);
    channels.node.hidden = !server.manages || server.only;
    newCategory.hidden = !server.arranges;
    mail.node.hidden = !isIn(server) || !isOwner(server);
    mail.input.checked = server.mailboxes;
    mail.input.disabled = !online;
    calls.node.hidden = !lead || server.calls === null || server.only; // that's what it's for
    calls.input.checked = server.calls === true;
    calls.input.disabled = !online;
    upload.node.hidden = !lead || !server.screens;
    uploads.value = server.upload ?? '';
    uploads.disabled = !online;
    const others = server.members.length > 1 || server.waiting > 0;
    kind.node.hidden = !isIn(server) || !isOwner(server) || !server.converts;
    kind.input.checked = server.only;
    kind.input.disabled = !online || others;
    kind.say(`No channels, and nobody can write here. It isn’t in anyone’s list of servers${others ? '. You can change this only while nobody else is on it' : ''}`);
    more.hidden = [here, channels, mail, calls, upload, kind].every(({ node }) => node.hidden);
    drawVersions(server);
  }
  /** Which of the two is older, if one is. Then it's clear who has to update. */
  function drawVersions(server) {
    versions.hidden = !isIn(server);
    const { version: mine } = usual();
    const than = compareVersions(mine, server.version);
    const [appTooOld, serverTooOld] = ['app-too-old', 'app-too-new'].map((what) => server.trouble === what); // too old to connect at all
    theirVersion.show(server.version, serverTooOld ? 'Too old for your app. Its host has to update it, then you can connect again'
      : than === 'newer' ? `Older than your app. Some new things only work once ${isOwner(server) || server.hosted ? 'you update it' : 'its host updates it'}`
      : than === 'same' ? 'The same as your app' : than === 'close' ? 'It fits your app. Only the last number is different' : than === 'older' ? ''
      : server.state === 'online' ? 'It doesn’t say which one it has' : 'You’ll see it once you’re connected', serverTooOld || than === 'newer');
    yourVersion.show(mine, appTooOld ? 'Too old for this server. Update CaelisLux, then you can connect again'
      : than === 'older' ? 'Older than this server. Some new things only work once you update it' : '', appTooOld || than === 'older');
  }
  function drawRoles(server) {
    setText(roleHelp, server.roles.length ? 'They decide who can do what, and show who belongs together.' : 'There are no roles yet. With them, you decide who can do what, and show who belongs together.');
    sync(roleList, [...server.roles, ...server.everywhere ? [{ id: null, name: 'Everyone' }] : []], {
      key: ({ id }) => id ?? 'everyone',
      make({ id }) {
        const node = button('sheet-link', '', () => leave((found) => roles(found, id)));
        node.append(id === null ? el('span', 'role-dot place-all') : dot({}), el('span', 'setting-name'), el('span', 'setting-summary'), icon('next'));
        return el('li', '', node);
      },
      update(row, one) {
        const [, mark, label, detail] = [row, ...row.firstChild.querySelectorAll('span')];
        if (one.id !== null) mark.style.backgroundColor = one.color ?? '';
        setText(label, one.name);
        setText(detail, one.id === null ? 'What people can do without a role' : `${count(server.members.filter((member) => member.roles.includes(one.id)).length, 'person', 'people')}${describePowers(one)}`);
      },
    });
  }
  /** On a server only for calls, where no list of members leads to them. */
  function drawPeople(server) {
    sync(people, server.members.toSorted((a, b) => (b.id === server.you) - (a.id === server.you) || a.name.localeCompare(b.name)), {
      key: ({ id }) => id,
      make({ id }) {
        const node = button('sheet-link', '', () => openPerson(shown, id));
        node.append(el('span', 'contact-avatar role-person-face'), el('span', 'setting-name'), el('span', 'setting-summary'), icon('next'));
        return el('li', '', node);
      },
      update(row, member) {
        paintFace(row.querySelector('.contact-avatar'), { ...member, server: server.id });
        setText(row.querySelector('.setting-name'), member.id === server.you ? `${member.name} (you)` : fullName(member));
        setText(row.querySelector('.setting-summary'), member.online ? 'Online' : 'Offline');
      },
    });
  }
  function drawYours(server, me, online) {
    const all = usual();
    chatting.hidden = server.only;
    names.hidden = !me;
    const changes = Boolean(server.usernames && all.username);
    for (const node of usernameParts) node.hidden = !changes;
    setText(name.nodes[2], `Leave it empty to use the name from your profile.${me?.username && !changes ? ` Your username stays @${me.username}.` : ''}`);
    setText(username.nodes[2], `Leave it empty to use @${all.username} from your profile. You can change it once a day.${server.numbers ? ' Admins here can see your earlier names and usernames.' : ''}`);
    const muted = isMuted(server);
    quiet.input.checked = muted;
    quiet.say(muted ? server.muted === true ? 'New messages make no sound, and they don’t count in the taskbar and in notifications' : describeMute(server) : 'Then new messages make no sound, and they don’t count in the taskbar and in notifications');
    times.hidden = !muted;
    [...times.children].forEach((node, index) => {
      const chosen = MUTES[index][1] === null && server.muted === true;
      node.classList.toggle('active', chosen);
      node.setAttribute('aria-pressed', String(chosen));
    });
    for (const [what, row, place] of [['typing', typing, 'Chat'], ['requests', requests, 'Private chats']]) {
      row.input.checked = server[what] && all[what];
      row.input.disabled = !all[what];
      row.say(all[what] ? row.text : `It’s off for all servers. You can change that in the settings, under ${place}`);
    }
    for (const input of [name.input, username.input]) input.disabled = !online;
  }

  function render() {
    if (shown === null || !panel.open) return;
    const server = now();
    if (!server || (server.deleted && !panel.dataset.deleted)) return panel.close();
    const before = saved(server);
    for (const [what, text] of wishes) if (text === before[what]) { wishes.delete(what); sent.delete(what); }
    const me = meOn(server);
    const online = server.state === 'online';
    const lead = isIn(server) && runs(server);
    const bans = lead || (isIn(server) && Boolean(server.powers?.yours.includes('ban')));

    const visible = { overview: true, people: lead && server.only, joining: lead, roles: lead && server.arranges && !server.only, bans, yours: isIn(server) };
    TABS.forEach((tab) => { tabOf(tab).hidden = !visible[tab]; });
    const chosen = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true');
    choose(chosen.hidden ? tabs.find((tab) => !tab.hidden) : chosen);
    // The lists are asked for when the window opens, when something about them has changed, and after being offline.
    if (!online) marks = {};
    else for (const [what, mark] of [['waiting', lead && server.approves && server.waiting], ['banned', bans && server.members.length]]) {
      if (mark === false || marks[what] === mark) continue;
      marks[what] = mark;
      void load(what);
    }

    for (const node of [$('server-panel-face'), face]) paintServer(node, server);
    setText($('server-panel-name'), wishes.get('title')?.trim() || server.name);
    setText($('server-panel-about'), !me || !isIn(server) ? '' : server.only && !lead ? 'Only for calls' : count(server.members.length, 'member', 'members'));
    $('server-waiting').hidden = !lead || !server.waiting;
    setText($('server-waiting'), String(server.waiting));
    tabOf('joining').ariaLabel = server.waiting ? `New people, ${server.waiting} waiting` : 'New people';
    for (const [what, { input }] of Object.entries(FIELDS)) {
      const text = wishes.get(what) ?? before[what];
      if (input.value !== text) input.value = text;
    }
    title.input.disabled = !online;
    drawOverview(server, me, online);
    if (lead) {
      approval.node.hidden = !server.approves;
      approval.input.checked = server.approval;
      approval.input.disabled = !online;
      inviting.node.querySelector('button').disabled = !online && !server.hosted;
      drawWaiting(server);
      if (server.arranges) drawRoles(server);
    }
    if (visible.people) drawPeople(server);
    if (bans) drawBanned(server);
    drawYours(server, me, online);

    $('server-delete').hidden = !canDelete(server);
    // The owner can't leave. Taking the server off the list is only of use while it doesn't answer.
    $('server-leave').hidden = (server.hosted && !server.deleted) || (online && isOwner(server));
    setText($('server-leave-text'), canLeave(server) ? 'Leave server' : server.state === 'waiting' ? 'Take back my request' : 'Remove from my list');

    const changes = unsaved().length;
    status.dataset.problem = note.problem ? 'yes' : '';
    setText(status, note.problem ? note.text : busy ? 'Saving…' : !online && isIn(server) ? 'You’re not connected to this server right now.' : changes ? 'Not saved yet' : note.text);
    setText(cancel, changes ? 'Cancel' : 'Close');
    saveButton.hidden = !me || !isIn(server);
    saveButton.disabled = busy || !changes || !online;
    cancel.disabled = busy;
  }

  // ---- Saving names ----

  const SAVE = {
    title: (server, text) => ask('server/change', { server, name: need(cleanServerName(text), `Server names have 1 to ${LIMITS.serverNameMax} characters.`) }),
    username: (server, text) => ask('username', { server, username: text ? need(cleanUsername(text), USERNAME_RULE) : null }), // before the name, because it can be taken
    name: (server, text) => ask('rename', { server, name: text ? need(cleanName(text), NAME_RULE) : null }),
  };
  async function save() {
    const id = shown;
    if (busy || !unsaved().length || now()?.state !== 'online') return;
    tell('');
    busy = true;
    render();
    let at = null;
    try {
      for (const what of Object.keys(SAVE).filter((one) => unsaved().includes(one))) {
        at = what;
        await SAVE[what](id, wishes.get(what).trim());
        sent.add(what);
      }
      tell('Saved.');
      // Normally, the news comes at once. An empty field becomes the name from your profile.
      setTimeout(() => { for (const what of sent) wishes.delete(what); sent.clear(); render(); }, 1000);
    } catch (error) {
      choose(tabOf(FIELDS[at].tab));
      tell(error.message, true);
    } finally {
      busy = false;
      render();
      if (note.problem) FIELDS[at].input.focus();
    }
  }
  for (const [what, { input }] of Object.entries(FIELDS)) {
    input.addEventListener('input', () => set(what, input.value));
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void save(); } });
  }

  // ---- Opening and closing ----

  $('server-leave').addEventListener('click', () => leaveDialog(now()));
  $('server-delete').addEventListener('click', () => deleteServerDialog(now()));

  /** Closes the window and goes on with `then(server)`. Closing by accident shouldn't lose what was typed. */
  function leave(then = () => {}) {
    if (busy) return;
    const go = () => { const server = now(); panel.close(); if (server) then(server); };
    if (!unsaved().length) return go();
    confirmDialog('Discard your changes?', 'The names stay the way they were.', 'Discard', () => { wishes.clear(); setTimeout(go); });
  }
  guard(panel, $('server-panel-close'), () => leave());
  panel.addEventListener('close', (event) => {
    if (event.target !== panel || panel.open) return;
    shown = null;
    lists = {};
  });

  return {
    /** Shows a server. `tab` is one of TABS, and `focus` the field or switch you're looking for. */
    open(server, tab = null, focus = null) {
      shown = server.id;
      wishes.clear();
      sent.clear();
      lists = {};
      marks = {};
      panel.dataset.deleted = server.deleted ? 'yes' : '';
      tell('');
      choose(tabOf(tab ?? 'overview'));
      if (!panel.open) panel.showModal();
      $('server-panes').scrollTop = 0;
      render();
      const target = { privacy: typing.input, calls: calls.input }[focus] ?? FIELDS[focus]?.input;
      (target ?? tabs.find((one) => one.getAttribute('aria-selected') === 'true')).focus();
      if (FIELDS[focus]) target.select();
    },
    /** A server has changed or is gone, and this window may show something of it. */
    changed({ id }) { if (shown === id) render(); },
  };
}
