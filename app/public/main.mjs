import { shorten, suggestUsername } from '/shared/text.mjs';
import { ask, listen, newNonce, progress, saveFile, upload } from './api.mjs';
import { save } from './attachments.mjs';
import { createBackupPage } from './backup.mjs';
import { createCategoryDialog, createChannelDialog, createChannelList } from './channels.mjs';
import { createColumns } from './columns.mjs';
import { createComposer } from './composer.mjs';
import { describeCall } from './calls.mjs';
import { askDialog, closeDialog, confirmDialog, hideDialog, introductionDialog, inviteDialog, joinDialog, leaveDialog, mailboxesDialog, openDialog, usernameDialog } from './dialogs.mjs';
import { $, badge, button, complain, el, icon, say, setText, sync } from './dom.mjs';
import { createBlocking } from './blocking.mjs';
import { createFriendsPage, describeDelivery, describeEnd, explainEnd, friendOf, isConnected } from './friends.mjs';
import { createHomePage } from './home.mjs';
import { createHostingPage } from './hosting.mjs';
import { onlyInvite, plainInvites } from './invites.mjs';
import { createNews } from './news.mjs';
import { createNotices } from './notices.mjs';
import { createWarnings } from './warnings.mjs';
import { describeSize } from '/shared/files.mjs';
import { closeMenu, openMenu } from './menu.mjs';
import { createMessageView } from './messages.mjs';
import { describeMute, isMuted } from './muting.mjs';
import { fullName, roleColor, sharesName, showNumber } from './names.mjs';
import { ROLES, createPersonPanel, personActions } from './people.mjs';
import { accentOf, copyPicture, inkOn, mediaUrl, paintFace, readable, setMediaRoot } from './pictures.mjs';
import { createPlacePanel } from './place-panel.mjs';
import { createProfile } from './profile.mjs';
import { isAdmin, isListed, may } from './rights.mjs';
import { createRolesPanel } from './roles-panel.mjs';
import { dot } from './roles.mjs';
import { createSearchPanel } from './search-panel.mjs';
import { createServerMenu } from './server-menu.mjs';
import { createServerPanel } from './server-panel.mjs';
import { paintServer, serverFace } from './server-picture.mjs';
import { createSettings } from './settings.mjs';
import { createShortcuts } from './shortcuts.mjs';
import { createThemes } from './themes.mjs';
import { play, setQuiet, setSounds } from './sounds.mjs';
import { isUnseen, markStatus, statusText } from './status.mjs';
import { createTrusted } from './trusted.mjs';
import { openViewer } from './viewer.mjs';
import { createWordsNote } from './words.mjs';
import { isNewer } from '/shared/version.mjs';
import { createUpdatesPage, installUpdate, lookForUpdate, openRelease, openServerRelease } from './updates.mjs';
import { createVoicePage } from './voice.mjs';
import { createVoiceSettings } from './voice-settings.mjs';

/** The page: which server and channel you look at, and everything around the messages. */

const app = { shortcuts: {}, trusted: [], version: '', sounds: true, typing: true, clean: true, requests: true, mailboxHint: false, backupHint: false, backup: null, background: false, updates: true, autoUpdate: false, update: null, news: { version: null, message: null, messages: [] }, unsaved: null, profile: null, problem: null };
const servers = new Map();
let chats = null; // your friends and the chats with them. For the page, it's like a server whose channels are the friends
let hosting = null; // the server on this PC, see lib/hosting.mjs. Null where there can't be one
let blocked = []; // the people you've blocked, see blocking.mjs
let asking = []; // requests from and to members of servers who want to be friends
let selected = null; // a server's ID, 'friends', 'home', or null for the page where you join a server
let opened = null; // the channel whose messages are shown: 'server/channel'
let loading = null; // the one whose messages are on their way: { key, asks, news }
const places = new Map(); // server ID -> the channel you were in
const refreshing = new Set(); // servers that you are trying to reach with the button
const numbered = new Map(); // server ID -> your username there, where yours was taken when you joined, until you've seen it
const waiting = new Map(); // 'server/channel' -> messages on their way
const ownPictures = new Map(); // file ID -> address of a picture you've just sent, so it isn't loaded again
const writers = new Map(); // 'server/channel' -> who is typing there: member ID -> until when
let running = false; // connected to the app's local part

const place = (id) => (id === 'friends' ? chats : servers.get(id));
const server = () => place(selected) ?? null;
/** The servers in the list on the left, see isListed(). */
const listed = () => [...servers.values()].filter(isListed);
const withFriends = () => selected === 'friends' && chats !== null;
const channel = () => server()?.channels.find((entry) => entry.id === places.get(selected)) ?? null;
const placeKey = (serverId = selected, channelId = places.get(selected)) => `${serverId}/${channelId}`;
const looking = () => document.visibilityState === 'visible' && document.hasFocus();

/** Someone on the open server, also when they left. `label` has the username too if others have the same name, and `tone` is the colour of their role. */
function person(id) {
  const current = server();
  const known = current?.members.find((member) => member.id === id) ?? current?.former.find((member) => member.id === id);
  const shared = Boolean(known?.username) && sharesName(current, known);
  return { name: 'Someone', ...known, id, server: selected, own: id === current?.you, tone: known ? roleColor(current, known) : null, shared, label: shared ? fullName(known) : known?.name ?? 'Someone', blocked: selected !== 'friends' && blocking.has(selected, id) };
}
const fileUrl = (file) => file.url ?? ownPictures.get(file.id) ?? mediaUrl(selected, file.id);

const blocking = createBlocking({ list: () => blocked, servers });
const view = createMessageView({
  person,
  url: fileUrl,
  older: (before) => ask('older', { server: selected, channel: places.get(selected), before }),
  newer: (after) => ask('newer', { server: selected, channel: places.get(selected), after }),
  around: (message) => ask('around', { server: selected, channel: places.get(selected), message }),
  canJump: () => withFriends() || server()?.searches === true,
  newest: showNewest,
  retry(nonce) {
    const entry = waiting.get(placeKey())?.find((message) => message.nonce === nonce);
    if (entry) void deliver(selected, places.get(selected), entry);
  },
  discard(nonce) { discard(selected, placeKey(), nonce); },
  onScroll: () => markRead(),
  onReply(message) { if (canWrite()) composer.reply(message); },
  onPerson: (id) => people.open(selected, id),
  onPicture: showPicture,
  onLink: (href) => trusted.open(href, { privately: selected === 'friends' }),
  invites: { servers, onJoin: (found) => askToJoin(found), onOpen: (id) => selectServer(id), onSeen: (link) => { if (chats && app.status !== 'hidden') ask('invite/look', { link }).catch(() => {}); } },
  actions: messageActions,
  callOf: (message) => describeCall(message.call, message.from === server().you, channel()?.name ?? 'your friend'),
  onCall: () => void voice.start(channel().id),
  delivery: (message, state) => describeDelivery(message, friendOf(chats, places.get('friends')) ?? { name: 'Your friend' }, state),
  beginning: () => (withFriends() ? 'This is where your chat begins.' : 'This is where the channel begins.'),
});

const composer = createComposer({
  send: post,
  async save(key, message, text) {
    const at = key.lastIndexOf('/');
    const [serverId, channelId] = [key.slice(0, at), Number(key.slice(at + 1))];
    const { message: changed } = await ask('message/edit', { server: serverId, channel: channelId, message: message.id, text });
    events.changed({ server: serverId, channel: channelId, message: changed });
  },
  editLast() {
    const last = opened === placeKey() && !view.isBack ? view.messages.findLast((message) => message.from === server().you) : null;
    if (!last || !canEdit(last)) return false;
    composer.edit(last);
    return true;
  },
  typing() { if (app.typing) ask('typing', { server: selected, channel: places.get(selected) }).catch(() => {}); },
  nameOf: (id) => person(id).label,
});

/** On a server, some channels are only for reading. */
const canWrite = () => channel()?.writes !== false;
/** Whether you can give this message a new text. Servers before 0.18.0 can't do that. */
function canEdit(message) {
  const current = server();
  if (message.nonce || message.call || message.from !== current.you || current.state !== 'online') return false;
  return withFriends() ? !channel().ended && !['refused', 'unsent', 'cut'].includes(message.state) : current.edits && canWrite();
}

/** What the menu of a message offers. */
function messageActions(message, node, clickedPicture) {
  const [current, here] = [server(), channel()];
  const online = current.state === 'online';
  const words = getSelection();
  const selection = words && !words.isCollapsed && node.contains(words.anchorNode) ? words.toString() : '';
  const remove = () => ask('message/delete', { server: current.id, channel: here.id, message: message.id });
  const all = (message.files ?? []).filter((file) => file.kind === 'picture');
  const pictures = clickedPicture ? [all[[...node.querySelectorAll('.image-open')].indexOf(clickedPicture)]] : all;
  const savePictures = async (list) => {
    say('Saving…');
    try {
      let last;
      for (const file of list) last = await saveFile(current.id, file, () => {});
      say(list.length > 1 ? `${list.length} pictures saved in Downloads\\CaelisLux.` : `Saved in Downloads\\CaelisLux as “${last.name}”.`);
    } catch (error) { say(''); complain(error); }
  };
  const own = message.from === current.you;
  const friend = withFriends() ? friendOf(chats, here.id) : null;
  const howFar = !friend ? 'It’s deleted for everyone. This can’t be undone.' : friend.ended ? 'It’s deleted on this device. This can’t be undone.' : !own ? `It’s only deleted on this device. ${friend.name} keeps it.`
    : message.state === 'waiting' && !friend.online ? 'It wasn’t sent yet.'
    : message.state.startsWith('held') && !friend.online ? `It’s deleted here and in ${friend.name}’s mailbox. This can’t be undone.` : `It’s deleted on both devices${friend.online ? '' : `, on the one of ${friend.name} once they’re online`}. This can’t be undone.`;
  if (message.call) return [{ icon: 'trash', label: 'Delete', danger: true, action: () => confirmDialog('Delete this call from the chat?', 'It’s only deleted on this device. This can’t be undone.', 'Delete', remove) }];
  return [
    ...online && !friend?.ended && canWrite() ? [{ icon: 'reply', label: 'Reply', action: () => composer.reply(message) }] : [],
    ...canEdit(message) ? [{ icon: 'edit', label: 'Edit', action: () => composer.edit(message) }] : [],
    ...message.text ? [{ icon: 'copy', label: selection ? 'Copy selection' : onlyInvite(message.text) ? 'Copy invite link' : 'Copy text', action: () => { navigator.clipboard.writeText(selection || message.text).then(() => say('Copied.'), () => complain('Copying didn’t work.')); } }] : [],
    ...pictures.length === 1 ? [{ icon: 'image', label: 'Copy picture', action: () => { copyPicture(fileUrl(pictures[0])).then(() => say('Copied.'), () => complain('Copying didn’t work. Try again.')); } }] : [],
    ...pictures.length ? [{ icon: 'download', label: pictures.length > 1 ? `Save all ${pictures.length} pictures` : 'Save picture', action: () => { void savePictures(pictures); } }] : [],
    ...online && (own || friend || isAdmin(current) || here.moderates) ? [{ icon: 'trash', label: 'Delete', danger: true, action: () => confirmDialog(own ? 'Delete your message?' : `Delete this message by ${person(message.from).label}?`,
      howFar, 'Delete', remove, el('p', 'dialog-quote', shorten(plainInvites(message.text), 200) || message.files.map(({ name }) => name).join(', '))) }] : [],
  ];
}

/** Opens a picture large. The arrow keys go through all pictures that are loaded in this channel. */
function showPicture(message, number) {
  const picturesOf = (one) => (one.files ?? []).filter((file) => file.kind === 'picture').map((file) => ({ ...file, url: fileUrl(file), author: person(one.from).label, server: selected }));
  if (message.nonce) return openViewer(picturesOf(message), number);
  const all = view.messages.flatMap(picturesOf);
  const before = view.messages.filter((one) => one.id < message.id).flatMap(picturesOf).length;
  openViewer(all, before + number, (picture, status) => save(picture.server, picture, status));
}

const goJoin = () => { selectServer(null); $('join-link').focus(); };
const columns = createColumns();
function openFriend(id) {
  if (selected !== 'friends') selectServer('friends');
  void selectChannel(id);
  document.body.dataset.view = 'chat';
}
const friends = createFriendsPage({ app, chats: () => chats, requests: () => asking, servers, blocking, openProfile: (id, from = 'friends') => people.open(from, id),
  openChat: (id) => openFriend(id),
  calls: { start: (id) => { openFriend(id); return voice.start(id); }, isIn: (id) => voice.callWith(id) !== null, tools: (id) => friendVolume(id) },
  isTyping: (id) => app.typing && (writers.get(`friends/${id}`)?.get(id) ?? 0) > Date.now() });
const renderWords = createWordsNote({ differ: friends.wordsDiffer });
/** Nobody has used this account yet. */
const isNew = () => !servers.size && !chats?.channels.length && !app.problem;
const backup = createBackupPage({ app, servers, isNew });
const home = createHomePage({ app, chats: () => chats, servers, friends, backup });
const news = createNews({ app, openLink: (href) => trusted.open(href), openRelease, isBusy: () => voice.server !== null, onChange: () => notices.render() });
const notices = createNotices(createWarnings({ news, chats: () => chats, servers, unsaved: () => app.unsaved, online: () => navigator.onLine, size: describeSize,
  retryServers: (ids) => Promise.all(ids.map((id) => ask('retry', { server: id }))), retryTor: () => ask('friends/tor/retry'), retryMailbox: () => ask('friends/mailbox/retry'),
  saveAccount: () => ask('account/save'), chooseMailbox: friends.chooseMailbox, offerMailboxes: mailboxesDialog, openSettings: (category) => settings.open(category),
  isMuted, isListed, applicants: (entry) => serverPanel.open(entry, 'joining'), hosting: () => hosting, startServer: () => ask('host/start'), manageServer: () => host.manage(),
  update: () => app.update, auto: () => app.autoUpdate, isNewer, installUpdate, lookForUpdate, openRelease, openServerRelease }));
const updates = createUpdatesPage({ app, news });
/** Your name on one server. With `username`, the window begins there. */
const rename = (entry, { username = false } = {}) => serverPanel.open(entry, 'yours', username ? 'username' : 'name');
const themes = createThemes({ repaint: () => view.refresh() });
/** Everything about voice channels, see voice.mjs. */
const voice = createVoicePage({ app, servers, chats: () => chats, onNoServer: explainCalls, isBlocked: blocking.has, openPerson: (id, member) => people.open(id, member), personMenu: memberMenu, onChange() { render(); fitCall(); },
  openSetting(id) {
    closeMenu();
    people.close();
    settings.open('voice', { point: id });
  },
  show(id, channelId) {
    if (selected !== id) selectServer(id);
    openChannel(channelId);
  } });
const shortcuts = createShortcuts({ app, use: voice.use, talk: voice.hold, isTalking: () => voice.server !== null, onChange() { voice.keysChanged(); render(); } });
const trusted = createTrusted({ app });
const settings = createSettings({ renderTrusted: trusted.render, renderUpdates: updates.render, openServer: (entry) => serverPanel.open(entry), shortcuts, voice: createVoiceSettings({ settings: () => app.voice, save(news) { app.voice = news; }, voice, holdKey: () => app.shortcuts.talk ?? null, chooseKey: () => settings.open('shortcuts', { point: 'shortcut-talk' }) }), renderLook: themes.render, app, servers, rename, roles: ROLES, join: goJoin, host: { possible: () => host.possible(), create: () => host.create(), manage: () => host.manage() }, renderFriends: friends.renderSettings, renderBackup: backup.renderSettings });
const host = createHostingPage({ app, hosting: () => hosting, servers, enter, invite, background: settings.setBackground, startup: settings.askStartup });
// On the open server, you can have a different name than in your profile.
/** Who still sees you as online whatever you choose, because their version is too old: names of servers and friends. */
const withoutStatus = () => [...[...servers.values()].filter(({ state, statuses }) => state === 'online' && !statuses), ...(chats?.friends ?? []).filter(({ statuses }) => !statuses).map(({ id }) => friendOf(chats, id))].map(({ name }) => name);
/** Without a mailbox, nothing from friends arrives while you look offline, so there's a question first. */
async function chooseStatus(status) {
  const choose = () => ask('status', { status });
  if (status !== 'hidden' || app.status === 'hidden' || !chats?.friends.length || chats.mailbox || chats.choosing) return choose();
  profile.closeCard();
  hideDialog(choose, friends.chooseMailbox);
}
const profile = createProfile({ app, withoutStatus, rename, chooseStatus, me() {
  if (withFriends()) {
    const state = isConnected(chats) ? 'online' : 'offline';
    return { id: 0, username: app.profile?.username, name: app.profile?.name || 'You', reach: chats.friends.length ? state : null, server: chats.friends.length ? { name: 'Friends', state } : null };
  }
  const current = server();
  const [first] = listed();
  const entry = current ?? first;
  const found = entry?.members.find((member) => member.id === entry.you);
  // On the home page, you're online as soon as anybody can see it.
  const reach = [...current ? [current.state === 'online'] : listed().map(({ state }) => state === 'online'), ...!current && chats?.friends.length ? [isConnected(chats)] : []];
  return { id: found?.id ?? 0, reach: !reach.length ? null : reach.includes(true) ? 'online' : 'offline', username: current ? found?.username : app.profile?.username, number: current ? found?.number : null, name: (current && found?.name) || app.profile?.name || 'You', role: current ? found?.role : undefined, server: current };
} });
const roles = createRolesPanel({ servers, back: (entry) => serverPanel.open(entry, 'roles') });
const serverPanel = createServerPanel({ servers, usual: () => ({ version: app.version, username: app.profile.username, typing: app.typing, requests: app.requests }), invite, manage: () => host.manage(), roles: roles.open,
  createChannel: (entry) => createChannel(entry), createCategory: createCategoryDialog, openPerson: (id, member) => people.open(id, member) });
const placePanel = createPlacePanel({ servers, manageRoles: roles.open });
const channelList = createChannelList({ voice, server: () => servers.get(selected) ?? null, create: createChannel, edit: placePanel, open: (id, options) => openChannel(id, options) });
const serverMenu = createServerMenu({ servers, settings: serverPanel.open, invite, createChannel, createCategory: createCategoryDialog, roles: roles.open, refresh: ({ id }) => refresh(id), manage: () => host.manage(), isStopped });
const search = createSearchPanel({
  place: () => { const here = channel(); return here && (withFriends() || server().searches) ? { server: selected, channel: here.id, private: withFriends() } : null; },
  person,
  nameOf: (id) => server()?.channels.find((entry) => entry.id === id)?.name ?? '',
  goTo,
  onChange: () => showMembersButton(),
});
const people = createPersonPanel({ voice: () => voice, place, rename, editProfile: profile.edit, friendActions: friends.actions, memberActions: friends.memberActions, giveRoles: roles.ofMember, describeEnd, isBlocked: blocking.has });

// ---- The rail and the start page ----

let unmuting = null;
/** A server that is muted for some time counts again as soon as that is over. */
function waitForUnmuting() {
  clearTimeout(unmuting);
  const next = Math.min(...[...servers.values()].filter((entry) => entry.muted !== true && isMuted(entry)).map(({ muted }) => muted));
  if (next !== Infinity) unmuting = setTimeout(render, Math.min(next - Date.now() + 50, 2 ** 31 - 1));
}

function renderRail() {
  waitForUnmuting();
  sync($('server-list'), listed(), {
    key: (entry) => entry.id,
    make(entry) {
      const node = el('button', 'server-button', serverFace(), el('span', 'server-label'));
      node.type = 'button';
      node.addEventListener('click', () => {
        selectServer(entry.id);
        if (server().state === 'offline') void refresh(entry.id);
      });
      node.addEventListener('contextmenu', (event) => serverMenu(event, node, entry.id));
      return el('li', '', node);
    },
    update(item, entry) {
      const node = item.firstChild;
      const face = node.firstChild;
      node.classList.toggle('selected', entry.id === selected);
      node.classList.toggle('away', entry.state !== 'online');
      node.setAttribute('aria-current', String(entry.id === selected));
      const quiet = isMuted(entry);
      const talking = voice.server === entry.id;
      const notes = [talking && 'in voice', entry.state === 'waiting' ? 'waiting to be let in' : entry.state !== 'online' && 'not connected', quiet && describeMute(entry).toLowerCase()].filter(Boolean);
      node.title = notes.length ? `${entry.name} (${notes.join(', ')})` : entry.name;
      node.classList.toggle('muted', quiet);
      paintServer(face, entry);
      if (!quiet) face.querySelector('.muted-mark')?.remove();
      else if (!face.querySelector('.muted-mark')) face.append(el('span', 'muted-mark', icon('bell-off')));
      if (!talking) face.querySelector('.talk-mark')?.remove();
      else if (!face.querySelector('.talk-mark')) face.append(el('span', 'talk-mark', icon('voice')));
      setText(node.lastChild, entry.name);
      badge(face, entry.channels.reduce((sum, { unread }) => sum + unread, entry.waiting), entry.waiting ? 'new messages and requests' : undefined);
    },
  });
  $('join-button').classList.toggle('active', !selected && (listed().length > 0 || Boolean(chats?.channels.length)));
  const node = $('friends-button');
  node.hidden = !chats;
  node.classList.toggle('selected', selected === 'friends');
  node.setAttribute('aria-current', String(selected === 'friends'));
  const asked = friends.countAsked();
  badge(node.firstElementChild, chats?.channels.reduce((sum, { unread }) => sum + unread, asked) ?? 0, asked ? 'new messages and requests' : undefined);
}

function renderStatus() {
  // Friends only count when there is no server, or the title bar would say "Connecting" for a while after every start.
  // Where you still have to be let in, there is nothing to be connected to yet.
  const joined = listed().filter(({ state }) => state !== 'waiting');
  const list = joined.length || !chats?.friends.length ? joined : [{ state: isConnected(chats) ? 'online' : chats.tor.state === 'failed' ? 'offline' : 'connecting', channels: [] }];
  const online = list.filter((entry) => entry.state === 'online').length;
  const label = $('local-label');
  setText($('local-text'), !running ? 'Not running' : !list.length ? 'Ready' : online === list.length ? 'Online' : online ? `${online} of ${list.length} servers` : list.some((entry) => entry.state === 'connecting') ? 'Connecting' : 'Offline');
  label.classList.toggle('reach-online', running && online > 0 && online === list.length);
  label.classList.toggle('reach-problem', !running);
  // The taskbar, the dot beside the clock and Windows' notifications follow this number.
  const counted = app.status === 'busy' ? [] : [...[...servers.values()].filter((entry) => !isMuted(entry)), ...chats ? [chats] : []];
  const unread = counted.flatMap((entry) => entry.channels).reduce((sum, entry) => sum + entry.unread, 0);
  document.title = `${unread ? `(${unread > 99 ? '99+' : unread}) ` : ''}${selected === 'home' ? 'Home · ' : server() ? `${server().name} · ` : ''}CaelisLux`;
}

function renderLobby() {
  $('join-card').hidden = Boolean(app.problem);
  $('problem-card').hidden = !app.problem;
  $('lobby-friend').hidden = !chats || chats.friends.length > 0;
  $('lobby-host').hidden = !host.possible();
  $('lobby-restore').hidden = !app.backup || !isNew();
  $('problem-with-backup').hidden = !app.backup;
  if (app.problem) {
    setText($('problem-text'), app.problem.message);
    $('problem-start-over').hidden = !app.problem.startOver;
  }
}

// ---- A server ----

function renderServer() {
  const current = server();
  document.body.dataset.panel = current ? 'contacts' : 'room';
  document.body.dataset.status = current ? 'connected' : 'idle';
  $('channel-column').hidden = !current;
  $('home-view').hidden = selected !== 'home';
  $('room-view').hidden = selected === 'home';
  $('home-button').setAttribute('aria-current', String(selected === 'home'));
  if (selected === 'home') home.render();
  document.body.dataset.room = 'off';
  if (!current) return search.moved();
  const chatting = withFriends();
  document.body.dataset.place = chatting ? 'friends' : 'server';
  const here = channel();
  const admin = isAdmin(current);
  setText($('server-name'), current.name);
  $('server-name').title = current.name;
  $('server-name').classList.toggle('long', current.name.length > 14);
  $('channel-actions').hidden = !may(current, 'invite');
  $('server-menu').hidden = chatting;
  $('requests-button').hidden = !chatting || Boolean(current.problem);
  $('friend-actions').hidden = !chatting || Boolean(current.problem);
  $('friend-notes').hidden = !chatting;
  $('waiting-button').hidden = !current.waiting;
  setText($('waiting-text'), current.waiting === 1 ? 'Someone wants to join' : `${current.waiting} people want to join`);
  for (const node of [$('channel-column'), $('channel-list')]) node.ariaLabel = chatting ? 'Friends' : 'Channels';

  if (chatting) friends.renderList($('channel-list'), here?.id);
  else channelList.render(here);

  // The chat's header and what to say when there is nothing to show.
  document.querySelector('.conversation-heading').hidden = !here;
  if (here) {
    setText($('channel-name'), here.name);
    setText($('channel-topic'), here.topic);
  }
  const friend = chatting && here ? friendOf(chats, here.id) : null;
  const face = $('conversation-face');
  if (friend) {
    paintFace(face, friend);
    if (!friend.avatar) Object.assign(face.style, { backgroundColor: accentOf(friend), color: inkOn(accentOf(friend)) });
    setText($('channel-topic'), friend.ended ? describeEnd(friend) : friend.online ? statusText(friend) : isUnseen(friend) ? `You look offline. What you write ${friend.mailbox ? 'goes into their mailbox.' : 'waits until you stop.'}` : friend.mailbox ? 'Offline. What you write waits in their mailbox.' : 'Offline. What you write is sent when you’re both online.');
    $('words-button').title = friend.checked ? 'Safety words (compared)' : 'Safety words (not compared yet)';
    $('words-button').classList.toggle('is-checked', friend.checked);
  } else {
    face.removeAttribute('style');
    face.className = 'conversation-icon';
    const symbol = here?.voice ? 'voice' : here?.limited ? 'lock' : 'hash';
    if (face.querySelector('use')?.getAttribute('href') !== `#i-${symbol}`) face.replaceChildren(icon(symbol));
    face.title = here?.limited ? 'Only some people can see this channel' : '';
  }
  const room = isRoom();
  document.querySelector('.conversation-panel').classList.toggle('is-room', room);
  const chatOpen = room && chatShown();
  document.body.dataset.room = !room ? 'off' : chatOpen ? 'chat' : 'people';
  const call = friend && voice.callWith(here.id);
  voice.renderRoom(call?.server ?? current, call?.channel ?? here, room, call);
  renderWords(friend, Boolean(call?.since));
  $('room-chat').hidden = !room;
  $('room-chat').setAttribute('aria-expanded', String(chatOpen));
  badge($('room-chat'), room && !chatOpen ? here.unread : 0);
  showMembersButton();
  $('call-button').hidden = !friend || Boolean(friend.ended) || Boolean(call);
  $('call-button').classList.toggle('faint', !friend?.online);
  $('friend-button').hidden = !friend;
  $('words-button').hidden = !friend || Boolean(friend.ended);
  $('ended-note').hidden = !friend?.ended;
  if (friend?.ended) {
    setText($('ended-text'), explainEnd(friend, app.status === 'hidden'));
    const buttons = friends.endButtons(friend);
    [$('ended-first'), $('ended-second')].forEach((node, index) => {
      const entry = buttons[index];
      node.hidden = !entry;
      setText(node, entry?.label ?? '');
      node.onclick = entry?.action ?? null;
    });
  }
  $('edit-channel').hidden = !here || chatting || !current.manages;
  $('members-button').hidden = chatting || !current.members.length;
  const online = current.state === 'online';
  $('offline-note').hidden = (online && !friend?.trouble) || !here;
  const mine = numbered.get(current.id);
  const fresh = Boolean(mine) && current.members.find(({ id }) => id === current.you)?.username === mine;
  $('username-note').hidden = !online || !(current.needsUsername || fresh);
  $('username-keep').hidden = !fresh;
  setText($('username-choose'), fresh ? 'Change it' : 'Choose');
  setText($('username-text'), fresh ? `Someone here already has “@${app.profile.username}”, so you’re @${mine} on this server.`
    : app.profile.username ? `Someone here already has “@${app.profile.username}”. Choose another username for this server.${servers.size > 1 ? ' You keep yours on your other servers.' : ''}` : 'You don’t have a username yet. It tells people with the same name apart.');
  setText($('offline-text'), friend?.trouble ?? whyNotHosted(current)?.join(' ') ?? current.reason ?? (current.state === 'connecting' ? 'Connecting…' : ''));
  const trying = current.state === 'connecting' || refreshing.has(current.id);
  const unanswered = current.state === 'waiting' || current.declined;
  for (const node of [$('offline-retry'), $('empty-retry')]) {
    setText(node, isStopped(current) ? 'Start server' : trying ? 'Trying…' : 'Refresh');
    node.setAttribute('aria-disabled', String(trying)); // not `disabled`: the button would lose the keyboard focus
    node.hidden = online || current.deleted || unanswered || (trying && !current.reason);
  }
  renderEmpty();
  if (!$('empty-state').hidden && opened !== placeKey()) $('offline-note').hidden = true; // the middle of the page says the same
  document.querySelector('.conversation-panel').classList.toggle('no-chat', !here && (chatting || unanswered || online)); // nobody to write to yet
  composer.setEnabled(here && online && !friend?.ended && canWrite(), !here ? '' : !online ? 'You can write again once you’re connected.' : canWrite() ? `Write to ${here.name}…` : 'You can’t write in this channel.', { files: here?.attaches !== false });
  if (!chatting) renderMembers(current);
  search.moved();
  renderTyping();
  people.render();
}

/** The server on this PC, after you've stopped it. */
function isStopped(entry) { return entry.hosted === true && hosting?.state === 'stopped'; }
/** Why the server on this PC isn't there, as [title, text], or null for any other reason. */
const whyNotHosted = (entry) => (isStopped(entry) ? ['Your server is stopped.', 'Nobody can reach it now. Everything on it stays.'] : entry.hosted && hosting?.state === 'failed' ? ['Your server isn’t running.', `${hosting.problem} CaelisLux keeps trying by itself.`] : null);

/** Tries at once whether a server is back, instead of waiting for the next time. */
async function refresh(id) {
  if (refreshing.has(id)) return;
  refreshing.add(id);
  renderServer();
  try {
    // A server on the same PC answers so fast that you couldn't see anything happen.
    const [{ online }] = await Promise.all([ask('retry', { server: id }), new Promise((resolve) => setTimeout(resolve, 600))]);
    if (!online && servers.has(id)) say(`${servers.get(id).name} still isn’t there.`);
  } catch (error) { complain(error); } finally {
    refreshing.delete(id);
    renderServer();
  }
}

/** Coming back to the window or to the Internet is a good moment to try again. */
function refreshAll() {
  if ([...servers.values()].some((entry) => ['offline', 'waiting'].includes(entry.state)) || chats?.members.some((member) => !member.online)) ask('retry').catch(() => {});
}

function renderEmpty() {
  const current = server();
  const show = current && $('message-list').hidden && !(channel() && opened !== placeKey() && current.state === 'online');
  $('empty-state').hidden = !show;
  $('empty-add').hidden = true;
  if (!show) return;
  if (withFriends() && !channel()) {
    $('empty-retry').hidden = $('empty-remove').hidden = true;
    $('empty-add').hidden = Boolean(chats.problem);
    setText($('empty-title'), chats.problem ? 'Your private chats can’t be opened' : 'Chat with a friend');
    return setText($('empty-text'), chats.problem ?? 'You don’t need a server for this. What you write goes from your device to theirs and is stored only there.');
  }
  if (refreshing.has(current.id) && current.state === 'connecting') return; // the button says it, and the text stays calm
  const away = !channel() || opened !== placeKey();
  const first = current.state === 'connecting' && !current.reason; // later, the page stays calm while it tries again
  setText($('empty-title'), !away ? 'Nothing here yet' : first ? 'Connecting…' : current.deleted ? 'This server was deleted' : current.state === 'refused' ? 'This server doesn’t let you in' : 'Can’t reach this server');
  setText($('empty-text'), !away ? (current.state === 'online' && canWrite() ? 'Write the first message!' : '') : first ? 'This takes a moment.' : `${current.reason ?? ''}${current.state === 'refused' ? '' : ' CaelisLux keeps trying by itself.'}`);
  if (current.state === 'online' && !channel()) {
    setText($('empty-title'), 'No channels for you yet');
    setText($('empty-text'), 'You can’t see any channel here at the moment. The owner or an admin can change that.');
  }
  const why = away && whyNotHosted(current);
  if (why) {
    setText($('empty-title'), why[0].slice(0, -1));
    setText($('empty-text'), why[1]);
  }
  if (current.state === 'waiting') {
    setText($('empty-title'), 'Waiting to be let in');
    setText($('empty-text'), 'The owner or an admin has to say yes first. The server opens here as soon as they do. You can close CaelisLux meanwhile.');
  } else if (current.declined) setText($('empty-text'), current.reason);
  if (!away) $('empty-retry').hidden = true;
  $('empty-remove').hidden = !(current.deleted || current.declined || current.state === 'waiting');
  setText($('empty-remove'), current.state === 'waiting' ? 'Take back my request' : 'Remove from my list');
}
$('empty-remove').addEventListener('click', () => { const current = server(); if (current) leaveDialog(current); });

/** The groups in the list of members: first the roles with one of their own, then everyone else who is online, then the rest. */
function groupMembers({ members, roles: all }) {
  const groups = [...all.filter(({ apart }) => apart).map((role) => ({ key: role.id, title: role.name, role, list: [] })), { key: 'online', title: 'Online', list: [] }];
  const offline = { key: 'offline', title: 'Offline', list: [] };
  for (const member of members) (member.online ? groups.find(({ role }) => !role || member.roles.includes(role.id)) : offline).list.push(member);
  return [...groups, offline].filter(({ list }) => list.length);
}

/** How loud you hear a friend, for their menu while you talk to them. */
function friendVolume(id) {
  const place = voice.callPlace();
  const found = place?.members.find((one) => one.id === id);
  return found && voice.canTune(place, found) ? ['line', { node: menuVolume(place, id) }, 'line'] : [];
}
function menuVolume(entry, member) {
  const volume = voice.makeVolume();
  volume.show(entry, member);
  return volume.node;
}
/** The right-click menu of a member, in the list of members or in a voice channel. */
function memberMenu(event, node, serverId, id) {
  if (serverId === 'friends') return friends.menu(event, node, id);
  const entry = servers.get(serverId);
  const found = entry?.members.find((one) => one.id === id);
  if (!found) return;
  const open = () => people.open(entry.id, id);
  openMenu(event, node, 'Member', personActions(entry, found, open, friends.memberActions(entry, found), roles.ofMember, [
    ...voice.canTune(entry, found) ? ['line', { node: menuVolume(entry, id) }, 'line'] : [], ...voice.personActions(entry, found)]));
}

function renderMembers(current) {
  const byName = (a, b) => a.name.localeCompare(b.name);
  sync($('member-list'), groupMembers(current), {
    key: ({ key }) => key,
    make: () => el('section', '', el('h3', 'member-group'), el('ul')),
    update(node, { title, role, list }) {
      node.firstChild.replaceChildren(...role ? [dot(role)] : [], el('span', 'member-group-name', title), ` · ${list.length}`);
      sync(node.lastChild, list.sort(byName), {
        key: (member) => member.id,
        make({ id }) {
          const node = button('member', '', () => people.open(current.id, id));
          node.append(el('span', 'contact-avatar'), el('span', 'contact-copy', el('span', 'contact-name'), el('span', 'contact-status')));
          node.addEventListener('contextmenu', (event) => memberMenu(event, node, current.id, id));
          return el('li', '', node);
        },
        update(line, member) {
          const item = line.firstChild;
          markStatus(item, member);
          paintFace(item.querySelector('.contact-avatar'), { ...member, server: current.id });
          const name = item.querySelector('.contact-name');
          setText(name, member.id === current.you ? `${member.name} (you)` : member.name);
          const tone = roleColor(current, member);
          name.style.color = tone ? readable(tone) : '';
          item.classList.toggle('blocked', blocking.has(current.id, member.id));
          setText(item.querySelector('.contact-status'), [blocking.has(current.id, member.id) && 'Blocked', ROLES[member.role], sharesName(current, member) && member.username && `@${member.username}`].filter(Boolean).join(' · '));
          item.title = [member.username && `@${member.username}`, member.number && `ID ${showNumber(member.number)}`, ['away', 'busy'].includes(member.status) && statusText(member)].filter(Boolean).join(' · ');
        },
      });
    },
  });
}

/** "Tom is typing…" under the messages. */
function renderTyping() {
  // These lists also say who is typing.
  if (withFriends()) friends.renderList($('channel-list'), channel()?.id);
  if (selected === 'home') home.render();
  const list = writers.get(opened);
  const names = [...list ?? []].filter(([, until]) => until > Date.now()).map(([id]) => person(id).label);
  $('typing-indicator').hidden = !names.length || !app.typing || server()?.typing === false || server()?.state !== 'online';
  if (names.length) setText($('typing-text'), names.length === 1 ? `${names[0]} is typing…` : names.length === 2 ? `${names[0]} and ${names[1]} are typing…` : 'Several people are typing…');
}

/** Someone wrote, or their time is up. */
function stopWriting(key, member) {
  if (writers.get(key)?.delete(member) && key === opened) renderTyping();
}

/** The list and the search share one place, so opening one closes the other. */
function setMembers(show) {
  if (show) search.close();
  document.body.dataset.members = show ? 'on' : 'off';
  showMembersButton();
}
/** On wide screens, the chat of a voice channel takes the place of the members. */
const hidesMembers = () => search.isOpen || (wide.matches && document.body.dataset.room === 'chat');
const showMembersButton = () => $('members-button').setAttribute('aria-expanded', String(document.body.dataset.members === 'on' && !hidesMembers()));

function render() {
  renderRail();
  renderServer();
  renderStatus();
  profile.render();
  voice.render();
  settings.render();
  friends.render();
  notices.render();
}

// ---- Moving around ----

/** What the page shows first: your friends at a glance, a server, or the page where you join one. */
const firstPlace = () => (chats?.channels.length ? 'home' : listed()[0]?.id ?? null);
/** The logo. With nobody to show and no server, the way in is the better home. */
const goHome = () => selectServer(listed().length || chats?.channels.length ? 'home' : null);

function selectServer(id) {
  selected = id;
  document.body.dataset.view = 'channels';
  if (id === null) renderLobby();
  else if (id !== 'home' && !channel() && server().channels.length) {
    const open = server().channels.filter(({ ended }) => !ended);
    places.set(id, (open.length ? open : server().channels).reduce((a, b) => ((b.last ?? 0) > (a.last ?? 0) ? b : a)).id);
  }
  // Without a chat there, what was open before must not stay on the page.
  if (!channel()) {
    view.clear();
    opened = null;
  }
  render();
  showChannel();
}

function selectChannel(id) {
  if (id === places.get(selected)) return;
  places.set(selected, id);
  render();
  return showChannel();
}

/** Whether the open channel is shown as a room with people in it: one for voice, on a server that is there. */
const isRoom = () => (withFriends() ? channel() !== null && voice.callWith(channel().id) !== null : Boolean(channel()?.voice) && server().state === 'online');
let roomChat = false; // whether its chat is open beside them. It stays the way you leave it
let callChat = null; // the same for a call with a friend, until it ends. Null: it's open if there's room for both
/** Whether messages of the open channel are on the page. In a voice channel, they only load once you open the chat. */
const chatShown = () => !isRoom() || (withFriends() ? callChat ?? roomWidth >= (voice.watching ? 1100 : 640) : roomChat);
function keepRoomChat(on) { if (withFriends()) callChat = on; else roomChat = on; }
let roomWidth = 1000; // of the open chat, in pixels. Below 640, lux.css shows either a call or its chat
let callFits = null; // the chat beside a call, as it was drawn
/** Opens or closes the chat beside a call if nobody has chosen that yet: after a change of the call, or of the width. */
function fitCall() {
  const now = withFriends() && isRoom() ? chatShown() : null;
  if (now === callFits) return;
  callFits = now;
  if (now === false) {
    opened = null;
    view.clear();
  }
  render();
  void showChannel();
}
new ResizeObserver(([{ contentRect }]) => { roomWidth = contentRect.width; fitCall(); }).observe(document.querySelector('.conversation-panel'));
function showRoomChat(on) {
  const before = chatShown();
  keepRoomChat(on);
  if (before === on) return;
  if (!on && isRoom()) {
    opened = null;
    view.clear();
  }
  render();
  void showChannel();
}

/** Shows a channel after a click. `chat`: in a voice channel also what was written there. */
function openChannel(id, { chat = false } = {}) {
  selectChannel(id);
  if (chat) showRoomChat(true);
  document.body.dataset.view = 'chat';
}

/** Shows a message in its place, also in another channel. */
async function goTo(channelId, message) {
  const key = placeKey(selected, channelId);
  document.body.dataset.view = 'chat';
  if (!wide.matches) search.close(); // it lies over the chat
  await (channelId === places.get(selected) ? showChannel() : selectChannel(channelId));
  if (!chatShown()) {
    keepRoomChat(true);
    render();
    await showChannel();
  }
  if (opened === key) await view.reveal(message);
}
/** The end of the open channel again, after you were far back in it. */
function showNewest() {
  opened = null;
  return showChannel();
}

/** Shows news about a channel, if it's the open one. News about one that is still loading waits, because the answer may be older. */
function inChannel(key, work) {
  if (key === opened) work();
  else if (key === loading?.key) loading.news.push(work);
}

/** Loads the messages of the chosen channel, unless they are shown already. */
async function showChannel() {
  const here = channel();
  const key = placeKey();
  if (!here || opened === key) return;
  opened = null;
  view.clear();
  composer.open(key);
  if (!chatShown()) return;
  const [serverId, unread, read] = [selected, here.unread, here.read];
  if (loading?.key !== key) loading = { key, asks: 0, news: [] };
  const mine = loading;
  mine.asks++;
  try {
    const page = await ask('open', { server: serverId, channel: here.id });
    if (placeKey() !== key || loading !== mine || !chatShown()) return;
    loading = null;
    opened = key;
    view.show(page, { readUpTo: unread ? read : null, waiting: waiting.get(key) ?? [] });
    for (const work of mine.news) work();
    if (matchMedia('(hover: hover)').matches && !document.querySelector('dialog[open]')) composer.focus();
    markRead();
  } catch (error) {
    // Without a connection, the page says so already, and it loads once the connection is back.
    if (placeKey() === key && error.code !== 'closed') complain(error);
  } finally { if (!--mine.asks && loading === mine) loading = null; }
  renderServer();
}

let reading = false;

/** Tells the server how far you've read: only when you really look at the end of the channel. */
async function markRead() {
  const here = channel();
  if (!here || opened !== placeKey() || !view.atBottom || !looking()) return;
  view.caughtUp();
  if (reading || !here.unread || server().state !== 'online') return;
  reading = true;
  try { await ask('read', { server: selected, channel: here.id, message: view.lastId }); } catch { /* Next time. */ }
  reading = false;
}

// ---- Writing ----

function settle(key, nonce) {
  const rest = (waiting.get(key) ?? []).filter((entry) => entry.nonce !== nonce);
  if (rest.length) waiting.set(key, rest);
  else waiting.delete(key);
  if (key === opened) { view.setWaiting(rest); renderEmpty(); }
}

/** Gives up a message that wasn't sent, or is still being sent. */
function discard(serverId, key, nonce) {
  const entry = waiting.get(key)?.find((message) => message.nonce === nonce);
  if (!entry) return;
  entry.stop?.abort();
  for (const file of entry.files) {
    if (file.upload) ask('upload/cancel', { server: serverId, upload: file.upload }).catch(() => {});
    if (file.url) URL.revokeObjectURL(file.url);
  }
  settle(key, nonce);
}

/** Uploads the files of a message, one after the other. Those that are already there aren't sent again. */
async function uploadFiles(serverId, channelId, entry, onProgress) {
  const total = entry.files.reduce((sum, { size }) => sum + size, 0);
  let before = 0;
  for (const file of entry.files) {
    file.upload ??= await upload(serverId, channelId, file.file, file.name, { signal: entry.stop.signal, onProgress: (done, size) => onProgress((before + done / size * file.size) / total) });
    before += file.size;
    onProgress(before / total);
  }
  return entry.files.map(({ upload: number, name }) => ({ upload: number, name }));
}

async function deliver(serverId, channelId, entry) {
  const key = placeKey(serverId, channelId);
  delete entry.problem;
  entry.done = 0;
  entry.stop = new AbortController();
  if (key === opened) view.setWaiting(waiting.get(key) ?? [], { jump: true });
  const onProgress = (done) => { entry.done = done; if (key === opened) view.showProgress(entry); };
  try {
    for (let again = false; ; again = true) {
      try {
        const files = await uploadFiles(serverId, channelId, entry, onProgress);
        const { message } = await ask('send', { server: serverId, channel: channelId, nonce: entry.nonce, text: entry.text, files, reply: entry.reply?.id ?? null });
        return arrive({ server: serverId, channel: channelId, message, nonce: entry.nonce });
      } catch (error) {
        // Uploads end with the connection. After a new one, the files have to be sent again.
        if (error.code !== 'upload-unknown' || again) throw error;
        for (const file of entry.files) delete file.upload;
      }
    }
  } catch (error) {
    if (error.code === 'cancelled') return;
    if (error.code === 'upload-unknown') for (const file of entry.files) delete file.upload;
    entry.problem = `Not sent. ${error.message}`;
    if (key === opened) view.setWaiting(waiting.get(key) ?? []);
  }
}

/** Sends what is in the message box. */
function post({ text, files, reply }) {
  const entry = { nonce: newNonce(), text, files, at: Date.now(), from: server().you,
    reply: reply && { id: reply.id, from: reply.from, text: shorten(reply.text, 160), file: reply.files?.[0] } };
  const key = placeKey();
  waiting.set(key, [...waiting.get(key) ?? [], entry]);
  if (view.isBack) void showNewest(); // what you write appears at the end
  void deliver(selected, places.get(selected), entry);
  renderEmpty();
}

// ---- What arrives ----

function arrive({ server: serverId, channel: channelId, message, nonce = null }) {
  const key = placeKey(serverId, channelId);
  const own = message.from === place(serverId)?.you;
  const sent = nonce && waiting.get(key)?.find((entry) => entry.nonce === nonce);
  if (sent) keepPictures(sent, message);
  stopWriting(key, message.from);
  inChannel(key, () => view.add(message, { nonce, seen: own || (looking() && view.atBottom) }));
  if (nonce) settle(key, nonce);
  if (!own && !(key === opened && looking()) && !isMuted(place(serverId)) && !blocking.has(serverId, message.from) && !message.call) void play('message');
  inChannel(key, () => { renderEmpty(); void markRead(); });
}

/** Your own picture is already on the screen. This way it stays there instead of being loaded from the server. */
function keepPictures({ files }, message) {
  files.forEach(({ url }, index) => { if (url && message.files?.[index]) ownPictures.set(message.files[index].id, url); });
  for (const [id, url] of ownPictures) {
    if (ownPictures.size <= 30) break;
    URL.revokeObjectURL(url);
    ownPictures.delete(id);
  }
}

const events = {
  status(status) {
    app.status = status;
    setQuiet(status === 'busy');
    render();
  },
  state(state) {
    const { version, status, sounds, typing, clean, requests, mailboxHint, backupHint, backup: lastBackup, background, unsaved, updates: looks, autoUpdate, update, news: sent, profile: saved, problem } = state;
    Object.assign(app, { version, status, sounds, typing, clean, requests, mailboxHint, backupHint, backup: lastBackup, background, unsaved, updates: looks, autoUpdate, update, news: sent, profile: saved, problem });
    app.voice = state.voice;
    app.shortcuts = state.shortcuts;
    app.trusted = state.trusted;
    setMediaRoot(state.media);
    setSounds(sounds);
    setQuiet(status === 'busy');
    columns.load(state.widths);
    themes.load(state.look);
    profile.load();
    servers.clear();
    for (const entry of state.servers) servers.set(entry.id, entry);
    chats = state.friends;
    hosting = state.hosting;
    asking = state.asking;
    blocked = state.blocked;
    voice.load(state.talk, state.voice, state.call);
    if (selected !== 'home' && (!place(selected) || servers.get(selected)?.only)) selected = null;
    opened = loading = null;
    if (state.ready) {
      selectServer(selected ?? firstPlace());
      void hideSplash().then(news.welcome); // over the animation, a window would look like a mistake
      backup.welcome();
    }
  },
  server(entry) {
    const before = servers.get(entry.id);
    servers.set(entry.id, entry);
    voice.serverChanged(entry, before);
    roles.changed(entry);
    serverPanel.changed(entry);
    placePanel.changed(entry);
    view.refreshInvites();
    if (entry.only && entry.id === selected) return selectServer(firstPlace()); // you've just made it one for calls
    if (entry.id === selected && !channel()) {
      // The channel you were in is gone, or the first connection has just told us the channels.
      const gone = entry.state === 'online' && before?.channels.find(({ id }) => id === places.get(selected));
      if (gone) say(entry.roles.length && !entry.manages ? `“${gone.name}” was deleted, or you can’t see it any more.` : `“${gone.name}” was deleted.`);
      opened = null;
      view.clear();
      if (entry.channels.length) places.set(selected, entry.channels[0].id);
    }
    render();
    if (entry.id !== selected) return;
    search.forget((one) => !entry.channels.some(({ id }) => id === one.channel));
    view.refresh();
    if (entry.state === 'online') void showChannel();
    void markRead();
  },
  shortcut: ({ action }) => shortcuts.use(action),
  lost: (news) => shortcuts.lost(news),
  hold: (news) => shortcuts.hold(news),
  /** The voice channel you're in. */
  talk(news) {
    voice.changed(news);
  },
  /** A call with a friend, see voice.mjs. */
  call(news) {
    voice.callChanged(news);
    if (!news.call) callChat = null;
    fitCall();
  },
  removed({ server: id }) {
    servers.delete(id);
    placePanel.changed({ id });
    serverPanel.changed({ id });
    view.refreshInvites();
    if (selected === id) { closeDialog(); selectServer(firstPlace()); } else render();
  },
  friends(news) {
    chats = news;
    if (selected === 'friends' && !channel()) {
      // This friend was removed, or the first one was added.
      opened = null;
      view.clear();
      places.delete('friends');
      if (chats.channels.length) places.set('friends', chats.channels[0].id);
    }
    if (selected === null) renderLobby();
    render();
    if (selected !== 'friends') return;
    view.refresh();
    void showChannel();
    void markRead();
  },
  hosting(news) {
    hosting = news;
    if (selected === null) renderLobby();
    render();
    host.changed();
  },
  /** What you've seen, and messages to everyone. */
  news(now) {
    app.news = now;
    news.arrived();
    updates.render();
    notices.render();
  },
  /** A newer version, and how far its download is. */
  update(news) {
    app.update = news;
    updates.render();
    notices.render();
  },
  hint(on) {
    app.mailboxHint = on;
    render();
  },
  /** When the last one was made. */
  backup(news) {
    app.backup = news;
    render();
  },
  befriended(news) {
    friends.befriended(news);
    void play('connected');
  },
  requests(list) {
    const before = asking;
    asking = list;
    renderRail();
    renderServer();
    friends.requestsChanged(before);
  },
  /** The people you've blocked. Their messages fold away, or come back. */
  blocked(list) {
    blocked = list;
    render();
    view.refresh();
  },
  /** Someone who was a friend wants to be one again. */
  again({ friend }) {
    const name = friendOf(chats, friend)?.name;
    if (name && !(friends.showsRequests() && looking())) say(`${name} wants to be friends again.`);
    void play('notification');
  },
  /** A member of a server wants to be your friend. */
  request({ server: serverId, member }) {
    const name = servers.get(serverId)?.members.find(({ id }) => id === member)?.name;
    if (name && !(friends.showsRequests() && looking())) say(`${name} wants to be your friend.`);
    void play('notification');
  },
  /** Someone has let you in. */
  admitted({ server: id, name, numbered: mine }) {
    if (mine) numbered.set(id, mine);
    say(`You were let in to “${name}”.`);
    void play('connected');
    render();
  },
  /** Someone wants to join a server that you help to run. */
  knock({ server: id, name }) {
    const entry = servers.get(id);
    if (!entry || isMuted(entry)) return;
    say(`${name} wants to join “${entry.name}”.`);
    void play('notification');
  },
  /** A message has a new text, or one of your private ones is further on its way, or a file arrived. */
  changed({ server: serverId, channel: channelId, message }) {
    const key = placeKey(serverId, channelId);
    composer.changed(key, message);
    if (serverId === selected) search.changed(channelId, message);
    inChannel(key, () => view.change(message));
  },
  peek: (news) => view.hearInvite(news),
  transfer({ server: serverId, channel: channelId, message, done, total }) { inChannel(placeKey(serverId, channelId), () => view.setTransfer(message, done, total)); },
  notice: ({ text }) => complain(text),
  message: arrive,
  deleted({ server: serverId, channel: channelId, message }) {
    const key = placeKey(serverId, channelId);
    composer.forget((place, { id }) => place === key && id === message);
    if (serverId === selected) search.forget((one) => one.channel === channelId && one.message.id === message);
    inChannel(key, () => { view.remove(message); renderEmpty(); });
  },
  /** Everything that someone wrote is gone: in one channel, or without one in all of them. */
  purged({ server: serverId, member, channel: channelId }) {
    composer.forget((place, { from }) => (channelId ? place === placeKey(serverId, channelId) : place?.startsWith(`${serverId}/`)) && from === member);
    if (serverId !== selected) return;
    search.forget((one) => one.message.from === member && (!channelId || one.channel === channelId));
    inChannel(channelId ? placeKey(serverId, channelId) : placeKey(), () => { view.removeFrom(member); renderEmpty(); });
  },
  typing({ server: serverId, channel: channelId, member }) {
    const key = placeKey(serverId, channelId);
    if (!writers.has(key)) writers.set(key, new Map());
    writers.get(key).set(member, Date.now() + 6000);
    if (key === opened || serverId === 'friends') renderTyping();
    setTimeout(renderTyping, 6100);
  },
  progress: ({ key, done, total }) => progress.get(key)?.(done, total),
  profile(saved) { app.profile = saved; profile.load(); },
  /** You've just decided what closing the window means. */
  background(on) { app.background = on; settings.render(); },
  /** Why the account file can't be saved, or null once it works again. */
  unsaved(problem) { app.unsaved = problem; notices.render(); },
  history({ server: serverId, channel: channelId, messages, more }) {
    inChannel(placeKey(serverId, channelId), () => { view.replace({ messages, more }); renderEmpty(); void markRead(); });
  },
};

async function stayConnected() {
  for (;;) {
    let problem = null;
    try {
      await listen((kind, value) => {
        if (!running) { running = true; $('action-error').hidden = true; }
        events[kind]?.(value);
      });
    } catch (error) { problem = error; }
    // The local part was started again and doesn't know this page any more.
    if (problem?.status === 403) return location.reload();
    running = false;
    voice.callChanged({ call: null, end: {} });
    voice.changed({ talk: null, reason: null });
    renderStatus();
    hideSplash();
    if (problem?.status === 409) complain(problem);
    else complain('CaelisLux isn’t running any more. Start it again, and this page continues by itself.');
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

// ---- Buttons ----

$('home-button').addEventListener('click', goHome);
$('join-button').addEventListener('click', goJoin);
$('friends-button').addEventListener('click', () => selectServer('friends'));
for (const name of ['lobby-add-friend', 'empty-add']) $(name).addEventListener('click', friends.add);
$('words-button').addEventListener('click', () => friends.showWords(channel().id));
$('call-button').addEventListener('click', () => void voice.start(channel().id));
$('friend-button').addEventListener('click', () => people.open('friends', channel().id));
$('settings-button').addEventListener('click', () => settings.open());
$('server-menu').addEventListener('click', () => { if (servers.has(selected)) serverPanel.open(server()); });
$('server-name').addEventListener('contextmenu', (event) => { if (servers.has(selected)) serverMenu(event, $('server-name'), selected); });
/** Why a call didn't work, when there's no server that both of you are on. */
function explainCalls(id) {
  const name = friendOf(chats, id)?.name ?? 'your friend';
  const online = [...servers.values()].filter(({ state }) => state === 'online');
  const [old, off, open] = [null, false, true].map((calls) => online.filter((entry) => entry.calls === calls));
  const list = (entries) => new Intl.ListFormat('en').format([...entries.slice(0, 3).map((entry) => `“${entry.name}”`), ...entries.length > 3 ? [`${entries.length - 3} more`] : []]);
  const text = [`Calls go through a server that you and ${name} are both on, because Tor is too slow for them. Nobody but the two of you can listen in.`,
    ...old.length ? [`${list(old)} can’t do that yet and need${old.length > 1 ? '' : 's'} an update.`] : [], ...off.length ? [`Private calls are switched off on ${list(off)}.`] : []].join(' ');
  const show = (more, label, action) => askDialog('No server for your call', `${text}${more}`, label, async () => action());
  const [mine, other] = [off.find(isAdmin), open.find((entry) => may(entry, 'invite'))];
  if (mine) return show(' You can change that in its settings.', 'Open settings', () => serverPanel.open(mine, 'overview', 'calls'));
  if (other) return show(` You could invite ${name} to “${other.name}”.`, 'Invite', () => invite(other));
  const later = old.length + off.length > 0; // one of those may be the right one
  if (host.possible()) return show(` ${later ? 'Until that changes, you' : 'You'} could host one on this PC that is only for calls. It stays out of your lists of servers, and nobody can write there.`, 'Host one for calls', () => host.create({ onlyCalls: true }));
  if (!later) return show(' Join the same one, then it works.', 'Join a server', () => goJoin());
  return openDialog('No server for your call', el('p', 'dialog-text', text), el('div', 'dialog-actions', el('span', 'spacer'), button('button button-primary', 'OK', closeDialog)));
}
function invite(entry) {
  // As long as only this PC reaches the server, letting friends in comes first.
  if (entry.hosted && !hosting?.open) host.manage({ inviting: true });
  else inviteDialog(entry, { friends: () => (chats && !chats.problem ? chats.friends.map(({ id }) => friendOf(chats, id)).filter(({ ended }) => !ended) : []), send: sendToFriend }).catch(complain);
}
/** Sends a text to a friend from somewhere else on the page. It throws when that didn't work. */
async function sendToFriend(id, text) {
  const entry = { nonce: newNonce(), text, files: [], reply: null, at: Date.now(), from: chats.you };
  const key = placeKey('friends', id);
  waiting.set(key, [...waiting.get(key) ?? [], entry]);
  await deliver('friends', id, entry);
  if (!entry.problem) return;
  settle(key, entry.nonce);
  throw new Error(entry.problem);
}
/** Makes a channel, in a category if one is given, and goes there. */
function createChannel(entry, category = null) {
  createChannelDialog(entry, category, (id) => {
    if (selected !== entry.id) selectServer(entry.id);
    openChannel(id);
  });
}
$('invite-button').addEventListener('click', () => invite(server()));
$('waiting-button').addEventListener('click', () => serverPanel.open(server(), 'joining'));
$('search-button').addEventListener('click', () => (search.isOpen ? search.close() : search.open()));
$('search-close').addEventListener('click', () => { search.close(); composer.focus(); });
$('lobby-host-button').addEventListener('click', () => host.create());
$('edit-channel').addEventListener('click', () => placePanel.channel(server(), channel()));
$('members-button').addEventListener('click', () => {
  const show = hidesMembers() || document.body.dataset.members !== 'on';
  if (show && wide.matches) showRoomChat(false);
  setMembers(show);
});
$('room-chat').addEventListener('click', () => {
  const show = !chatShown();
  if (show) search.close(); // there isn't room for both
  showRoomChat(show);
});
document.querySelector('.conversation-panel').addEventListener('drop', (event) => { if (isRoom() && event.dataTransfer?.types.includes('Files')) showRoomChat(true); }); // that's where the files went
$('back-button').addEventListener('click', () => { document.body.dataset.view = 'channels'; });
for (const name of ['offline-retry', 'empty-retry']) $(name).addEventListener('click', () => { if (isStopped(server())) ask('host/start').catch(complain); else void refresh(selected); });
$('username-keep').addEventListener('click', () => { numbered.delete(selected); render(); });
$('username-choose').addEventListener('click', () => {
  const { id, needsUsername } = server();
  if (!needsUsername) return rename(server(), { username: true });
  usernameDialog({ taken: app.profile.username, elsewhere: servers.size > 1, suggestion: suggestUsername(app.profile.name), label: 'Save', async submit(username, leave) {
    await ask('username', { server: id, username });
    leave();
    say(`Your username is @${username}.`);
  } });
});
$('action-error').addEventListener('click', () => { $('action-error').hidden = true; });
$('problem-retry').addEventListener('click', () => { ask('account/retry').catch(complain); });
$('problem-reset').addEventListener('click', () => { ask('account/start-over').catch(complain); });

function joinProblem(text) {
  $('join-error').textContent = text ?? '';
  $('join-error').hidden = !text;
}

/** Joins with the username from your profile. `username` is for servers that are too old to add a number to one that is taken. */
async function join(link, username = null, leave = () => {}) {
  const { server: id, numbered: mine, waiting: unanswered } = await ask('join', { link, username });
  $('join-link').value = '';
  leave();
  await enter(id, mine, undefined, !unanswered);
  const entry = servers.get(id);
  if (!entry?.only) return;
  if (selected === null) selectServer(firstPlace());
  say(unanswered ? `Your request to join “${entry.name}” is sent. You find it in the settings, under Servers.` : `You’re on “${entry.name}” now. Calls with friends there can go through it.`);
}
/** The same after a click in a window. Servers that are too old to add a number ask for another username. */
async function joinWith(link, leave) {
  try { await join(link, null, leave); } catch (error) {
    if (error.code !== 'username-taken') throw error;
    usernameDialog({ taken: app.profile.username, elsewhere: servers.size > 0, label: 'Join', submit: (other, close) => join(link, other, close) });
  }
}
/** An invite in a message. Nothing is sent to its server before you've seen where it leads, and agreed. */
function askToJoin({ link, invite: found }) {
  const start = () => joinDialog(found, { known: servers.get(found.serverId) ?? null, profile: app.profile, privately: withFriends() }, (leave) => joinWith(link, leave));
  if (app.profile?.name && app.profile.username) return void start();
  introductionDialog(app.profile, async (names) => { await ask('profile', names); Object.assign(app.profile, names); start(); }, 'Continue');
}

/** Shows a server you've just joined or made. `mine` is your username there if yours was taken, and `ready` tells when everything is known. */
async function enter(id, mine = null, ready = () => servers.has(id), loud = true) {
  if (mine) numbered.set(id, mine);
  // The list with the new server may arrive a moment after the answer.
  for (let i = 0; i < 100 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  if (servers.has(id) && isListed(servers.get(id))) selectServer(id);
  if (loud) void play('connected');
}

async function tryJoin(link) {
  $('join-submit').disabled = true;
  setText($('join-submit-text'), 'Connecting…');
  try { await join(link); } catch (error) {
    if (error.code !== 'username-taken') joinProblem(error.message);
    else usernameDialog({ taken: app.profile.username, elsewhere: servers.size > 0, label: 'Join', submit: (other, leave) => join(link, other, leave) });
  } finally {
    $('join-submit').disabled = false;
    setText($('join-submit-text'), 'Join');
  }
}

$('join-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('join-submit').disabled) return;
  const link = $('join-link').value.trim();
  joinProblem(null);
  if (!link) {
    joinProblem('Paste the invite link you were given.');
    return $('join-link').focus();
  }
  // The app's local part reads it. This only keeps people from choosing a name first when the text can't be a link.
  if (!/caelislux:\/\/join\/[\w-]{40}/.test(link.replace(/\s+/g, ''))) {
    joinProblem('This isn’t a complete CaelisLux invite link. Copy the whole link and paste it again.');
    return $('join-link').focus();
  }
  if (app.profile?.name && app.profile.username) return void tryJoin(link);
  introductionDialog(app.profile, async (names) => {
    await ask('profile', names);
    closeDialog();
    void tryJoin(link);
  });
});

window.addEventListener('focus', () => { void markRead(); refreshAll(); });
window.addEventListener('online', refreshAll);
document.addEventListener('visibilitychange', () => { void markRead(); });

// ---- Start ----

const startedAt = performance.now();
let splashGone = null;
/** Gives a promise for the moment when it's gone. */
function hideSplash() {
  const splash = $('splash');
  // The short animation plays once to its end.
  splashGone ??= new Promise((resolve) => {
    setTimeout(() => {
      splash.classList.add('splash-done');
      setTimeout(() => { splash.hidden = true; resolve(); }, 400);
    }, Math.max(0, 1600 - (performance.now() - startedAt)));
  });
  return splashGone;
}
$('splash').addEventListener('click', () => { $('splash').hidden = true; });

const wide = matchMedia('(min-width: 1001px)');
wide.addEventListener('change', () => setMembers(wide.matches));
setMembers(wide.matches);
// On narrow screens the list lies over the chat and its own button. A tap beside it or Escape closes it.
const listInTheWay = () => !wide.matches && (search.isOpen || document.body.dataset.members === 'on');
document.addEventListener('click', (event) => {
  if (!listInTheWay() || event.target.closest('.member-panel, .search-panel, #members-button, #search-button, dialog')) return;
  event.preventDefault();
  event.stopPropagation();
  search.close();
  setMembers(false);
}, true);
document.addEventListener('keydown', (event) => {
  if (document.querySelector('dialog[open]')) return;
  if (event.key.toLowerCase() === 'f' && event.ctrlKey && !event.altKey && !event.shiftKey && !$('search-button').hidden) {
    event.preventDefault();
    search.open();
  } else if (event.key === 'Escape' && search.isOpen && (!wide.matches || event.target.closest?.('.search-panel'))) {
    event.preventDefault();
    search.close();
    composer.focus();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented || !listInTheWay() || document.querySelector('dialog[open]')) return;
  setMembers(false);
  $('members-button').focus();
});
renderLobby();
void stayConnected();
