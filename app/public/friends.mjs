import { describeSize } from '/shared/files.mjs';
import { ask } from './api.mjs';
import { askDialog, closeDialog, confirmDialog, field, form, mailboxDialog, nameFirstDialog, openDialog } from './dialogs.mjs';
import { $, badge, button, clock, complain, el, say, setText, sync } from './dom.mjs';
import { openMenu } from './menu.mjs';
import { paintFace } from './pictures.mjs';
import { UNSEEN, isUnseen, markStatus, statusText } from './status.mjs';

/** Private chats: the list of friends, adding one with a code or from a server, the safety words, and their part of the settings. */

/** Everything about one friend, from the news of the app's local part. `ended` is for someone who was one: the chat is left, and perhaps a request to be friends again. */
export function friendOf(chats, id) {
  const member = chats?.members.find((one) => one.id === id);
  return member && { ...member, ...chats.friends.find((one) => one.id === id), server: 'friends' };
}

/** Whether friends can reach you, or one of them does already. */
export const isConnected = (chats) => chats.tor.reachable || chats.members.some(({ id, online }) => id !== chats.you && online);

/** What Tor is doing, for people who have or add friends. Null when everything is fine. */
function torNote({ tor }) {
  if (tor.state === 'ready') return tor.reachable ? null : 'Almost connected…';
  if (tor.state === 'starting') return tor.problem ?? `Connecting to Tor… ${tor.progress} %`;
  return tor.state === 'failed' ? `${tor.problem ?? 'Tor didn’t start.'} CaelisLux tries again by itself.` : null;
}

/** What is left with someone who was a friend, in a few words. */
export const describeEnd = ({ asked, asking, declined, blocked }) => (blocked ? 'Blocked' : asked ? 'Wants to be friends again' : asking ? 'You asked to be friends again' : declined ? 'Declined your request' : 'No longer friends');
/** The same as a sentence, above the buttons in the chat. `hidden`: you look offline, so nothing goes out now. */
export function explainEnd({ name, again, asked, asking, heard, declined, lost, blocked }, hidden) {
  if (blocked) return `You’ve blocked ${name}. You can still read this chat.`;
  if (asked) return `${name} wants to be friends again.`;
  if (asking) return heard ? `You asked ${name} to be friends again. They haven’t answered yet.` : `You asked ${name} to be friends again. ${hidden ? 'It goes out once you stop looking offline.' : 'They’ll see it once you’re both online.'}`;
  if (declined) return `${name} declined your request. You can still read this chat.`;
  if (lost) return `Your request didn’t reach ${name}. To be friends again, you need a new code.`;
  return `You and ${name} are no longer friends. You can still read this chat.${again ? '' : ' To be friends again, you need a new code.'}`;
}

/** `chats()` gives the latest news about friends, `requests()` the open ones from and to members of `servers`, `openChat(id)` shows a chat, `openProfile(id)` the profile of a friend. `calls` is for calling them, see voice.mjs. */
export function createFriendsPage({ app, chats, requests, servers, blocking, openChat, openProfile, isTyping, calls }) {
  // ---- Adding a friend ----

  let adding = null; // the open window: { show() }
  let refresh = null;

  /** Your code, for the friend who should enter it. */
  function codeView(code) {
    if (code.state === 'failed') return [el('p', 'setting-warning', code.problem), el('div', 'dialog-actions', button('button button-secondary', 'Back', () => act('friend/code/cancel')), el('span', 'spacer'), button('button button-primary', 'Make a new code', () => act('friend/code')))];
    const stop = button('button button-secondary', 'Stop', () => act('friend/code/cancel'));
    if (code.state !== 'ready') return [el('p', 'dialog-text working', code.state === 'meeting' ? 'Someone is using your code…' : `Getting your code ready. This can take a minute. ${torNote(chats()) ?? ''}`), el('div', 'dialog-actions', stop)];
    const text = el('output', 'friend-code', code.text);
    const copy = button('button button-primary', 'Copy code', async () => {
      try {
        await navigator.clipboard.writeText(code.text);
        setText(copy, 'Copied');
        setTimeout(() => setText(copy, 'Copy code'), 2000);
      } catch { getSelection().selectAllChildren(text); }
    });
    return [el('p', 'dialog-text', 'Send this code to your friend, or read the words to them. Use a way you trust, because whoever enters it first becomes your friend.'), text,
      el('ol', 'word-list', ...code.words.map((word) => el('li', '', word))),
      el('p', 'field-help', `It works once, until ${clock(code.expires)}. Keep CaelisLux open until your friend has entered it.`),
      el('div', 'dialog-actions', stop, el('span', 'spacer'), copy)];
  }

  /** Starts something whose result comes as news. */
  function act(action, data) { ask(action, data).catch(complain); }

  function chooseView() {
    const code = field('Your friend’s code', { placeholder: 'XXXX-XXXX-XXXX-…', help: 'The letters and numbers, or the twelve words. This can take a minute.' });
    code.input.classList.add('code-input');
    const status = el('p', 'dialog-text working');
    status.hidden = true;
    const cancel = button('button button-secondary', 'Cancel', () => act('friend/add/cancel'));
    cancel.hidden = true;
    refresh = () => {
      const { joining } = chats();
      status.hidden = cancel.hidden = !joining;
      code.input.readOnly = Boolean(joining);
      setText(status, { starting: torNote(chats()) ?? 'Connecting to Tor…', connecting: 'Looking for your friend…', meeting: 'Found! You’re getting to know each other…' }[joining] ?? '');
    };
    const enter = form([...code.nodes, status], 'Add friend', async () => {
      const mine = adding;
      try {
        const { friend } = await ask('friend/add', { code: code.input.value });
        if (adding === mine) closeDialog();
        added(friend);
      } catch (error) {
        if (error.code !== 'cancelled') throw error;
      }
    }, cancel);
    return [el('p', 'dialog-text', 'One of you makes a code, and the other one enters it. You only need to do this once.'),
      el('section', 'dialog-section code-start', el('div', '', el('h3', '', 'You make the code'), el('p', 'field-help', 'Then send it to your friend.')), button('button button-secondary', 'Make a code', () => act('friend/code'))),
      el('section', 'dialog-section', el('h3', '', 'You got a code'), enter)];
  }

  /** The friend is in the list a moment after the answer. */
  async function added(id) {
    for (let i = 0; i < 100 && !friendOf(chats(), id); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    if (friendOf(chats(), id)) openChat(id, { isNew: true });
  }

  function add() {
    if (!app.profile?.name) {
      return nameFirstDialog(async (name) => { await ask('profile', { name }); app.profile = { ...app.profile, name }; add(); });
    }
    let shown = null;
    const body = el('div', 'add-friend');
    const mine = adding = { show() {
      const { code } = chats();
      // Rebuilt only when it's another step, so what you've typed stays.
      const step = code ? `${code.state} ${code.text ?? ''} ${code.state === 'preparing' ? torNote(chats()) : ''}` : 'choose';
      if (step !== shown) {
        shown = step;
        refresh = null;
        body.replaceChildren(...code ? codeView(code) : chooseView());
      }
      refresh?.();
    } };
    mine.show();
    void openDialog('Add a friend', body).then(() => { if (adding === mine) adding = refresh = null; });
  }

  // ---- One friend ----

  function showWords(id) {
    const { name, words, checked } = friendOf(chats(), id) ?? {};
    if (!words) return; // no friend any more since the menu was opened
    const mark = (value) => async () => { await ask('friend/checked', { friend: id, checked: value }); closeDialog(); };
    openDialog('Safety words', form([el('p', 'dialog-text', `Read these words to each other in a call, or when you meet. Don’t send them in a message. If both of you see the same ones, it’s really ${name}, and nobody reads or listens along.`),
      el('ol', 'word-list safety', ...words.map((word) => el('li', '', word))),
      el('p', 'field-help', checked ? 'You compared them already.' : `If they are different, someone sits between you. Then remove ${name} and add them again with a code.`)],
    checked ? 'Done' : 'They are the same', checked ? closeDialog : mark(true), checked ? button('button button-secondary', 'Not compared yet', () => { mark(false)().catch(complain); }) : button('button button-secondary', 'Close', closeDialog)));
  }
  /** The words are different. */
  const wordsDiffer = (friend) => askDialog(`Someone may sit between you and ${friend.name}`, 'Read the words once more, slowly and in the same order. If they really are different, someone else can read this chat and hear your calls.', `Remove ${friend.name}…`, () => remove(friend),
    el('p', 'field-help', `Then add ${friend.name} again with a code from “Add a friend”, and tell them the code when you meet or on the phone, not through a server.`));
  const clear = ({ id, name }) => confirmDialog(`Clear the chat with ${name}?`, `All messages and files are deleted on this device. ${name} keeps theirs. This can’t be undone.`, 'Clear chat', () => ask('friend/clear', { friend: id }));
  function remove({ id, name }) {
    const chat = Object.assign(el('input'), { type: 'checkbox' });
    confirmDialog(`Remove ${name}?`, `You can’t write to each other any more, and ${name} sees that you’re no longer friends. Both of you keep the chat and can ask to be friends again.`, 'Remove friend', async () => {
      await ask('friend/remove', { friend: id, chat: chat.checked });
      say(`${name} was removed.`);
    }, el('label', 'dialog-check', chat, el('span', '', 'Also delete the chat on this device. Then it takes a new code to be friends again.')),
    el('p', 'field-help', `If you don’t want to hear from ${name} at all, block them instead.`));
  }
  const removeChat = ({ id, name, again }) => confirmDialog(`Delete the chat with ${name}?`, `All its messages and files are deleted on this device. This can’t be undone.${again ? ' To be friends again, you’ll need a new code.' : ''}`, 'Delete chat', async () => {
    await ask('friend/remove', { friend: id, chat: true });
    say(`The chat with ${name} was deleted.`);
  });
  /** What you can do with a friend, for the menu and the profile. */
  const actions = (friend) => friend.ended ? [
    ...friend.blocked ? [] : askingAgain(friend),
    { icon: 'trash', label: 'Delete chat', danger: true, action: () => removeChat(friend) },
    blocking.friendAction(friend),
  ] : [
    ...friend.online && !calls.isIn(friend.id) ? [{ icon: 'phone', label: 'Call', action: () => void calls.start(friend.id) }] : [],
    { icon: 'shield', label: 'Safety words', action: () => showWords(friend.id) },
    { icon: 'trash', label: 'Clear chat', danger: true, action: () => clear(friend) },
    { icon: 'kick', label: 'Remove friend', danger: true, action: () => remove(friend) },
    blocking.friendAction(friend),
  ];
  /** Being friends again: asking, answering, or with a new code when the keys are gone. */
  function askingAgain({ id, name, again, asked, asking, declined }) {
    const answer = (action) => () => act(action, { friend: id });
    if (asked) return [{ icon: 'check', label: 'Accept', main: true, action: answer('friend/again') }, { icon: 'close', label: 'Decline', action: answer('friend/again/end') }];
    if (asking) return [{ icon: 'close', label: 'Take back request', action: answer('friend/again/end') }];
    if (!again) return [{ icon: 'invite', label: 'Add with a code', main: true, action: add }];
    return [{ icon: 'invite', label: declined ? 'Ask again' : 'Add again', main: true, async action() {
      try {
        await ask('friend/again', { friend: id });
        say(`You asked ${name} to be friends again.`);
      } catch (error) { complain(error); }
    } }];
  }
  /** What stands in the place of the message box: [the main button or null, another one]. */
  function endButtons(friend) {
    const last = { label: 'Delete chat', action: () => removeChat(friend) };
    if (friend.blocked) return [blocking.friendAction(friend), last];
    const ways = askingAgain(friend);
    return friend.asking ? [null, ...ways] : friend.asked ? ways : [...ways, last];
  }

  // ---- Friends from a server ----

  const over = ({ state }) => state === 'failed' || state === 'declined';
  const answer = (action, { server, member }) => act(`request/${action}`, { server, member });
  async function askMember(server, member, { again = false } = {}) {
    try {
      const { waiting } = await ask('request/ask', { server: server.id, member: member.id });
      if (waiting) say(`${member.name} is offline. Your request goes out once you’re both online.`);
      else if (!again) say(`You asked ${member.name}. You can chat once they accept.`);
    } catch (error) { complain(error); }
  }

  /** What brings you to a private chat with a member of a server, for the menu and the profile. */
  function memberActions(server, member) {
    if (member.id === server.you) return [];
    const isMember = ({ places = [] }) => places.some((one) => one.server === server.id && one.member === member.id);
    const friend = chats()?.friends.find(isMember);
    const block = blocking.memberAction(server, member, Boolean(friend));
    return !chats() || chats().problem || blocking.has(server.id, member.id) ? [block] : [...befriendActions(server, member, friend), block];
  }
  function befriendActions(server, member, friend) {
    if (friend) return [{ icon: 'chat', label: 'Private chat', main: true, action: () => openChat(friend.id) }];
    const request = requests().find((one) => one.server === server.id && one.member === member.id);
    if (!request || over(request)) return server.befriends && server.state === 'online' ? [{ icon: 'invite', label: 'Add friend', main: true, action: () => askMember(server, member) }] : [];
    if (request.state !== 'asked') return [{ icon: 'close', label: ['asking', 'waiting'].includes(request.state) ? 'Take back request' : 'Stop connecting', action: () => answer('end', request) }];
    return [{ icon: 'invite', label: 'Accept request', main: true, action: () => answer('accept', request) }, { icon: 'close', label: 'Decline request', action: () => answer('end', request) }];
  }

  function describeRequest({ state, problem, agreed, person: { name } }) {
    const fixed = problem ?? { waiting: agreed ? 'You accepted. It goes on once you’re both online.' : 'Goes out once you’re both online', asked: 'Wants to be your friend', asking: 'Hasn’t answered yet', declined: 'Declined your request' }[state];
    if (fixed) return fixed;
    if (chats().tor.state !== 'ready') return torNote(chats()) ?? 'Connecting to Tor…';
    return { preparing: 'Getting ready. This can take half a minute…', ready: `Waiting for ${name}…`, joining: `They accepted. Looking for ${name}…` }[state];
  }

  // The requests lie behind the button beside "Friends".
  const panel = $('requests-panel');
  const opener = $('requests-button');
  const showsRequests = () => panel.matches(':popover-open');
  function placePanel() {
    const column = $('channel-column'); // by its place in the page, because it may still be gliding in
    const start = column.offsetParent.getBoundingClientRect().left + column.offsetLeft;
    const at = opener.getBoundingClientRect();
    const width = Math.min(Math.max(column.offsetWidth - 32, 300), innerWidth - 24);
    Object.assign(panel.style, { width: `${width}px`, left: `${Math.max(12, Math.min(start + 10, innerWidth - width - 12))}px`, top: `${at.bottom + 10}px`, maxHeight: `${Math.max(160, innerHeight - at.bottom - 34)}px` });
  }
  panel.addEventListener('beforetoggle', ({ newState }) => { if (newState === 'open') placePanel(); });
  window.addEventListener('resize', () => {
    if (!showsRequests()) return;
    if (opener.checkVisibility()) placePanel(); else panel.hidePopover(); // a narrow window shows only the chat
  });

  function personOf({ server, member }) {
    const place = servers.get(server);
    return place?.members.find(({ id }) => id === member) ?? place?.former.find(({ id }) => id === member) ?? null;
  }

  /** Also from people who were friends. They need no server for it. */
  const all = () => [...(chats()?.members ?? []).filter(({ asked, asking }) => asked || asking).map((friend) => ({ server: 'friends', member: friend.id, state: friend.asked ? 'asked' : 'again', friend })), ...requests()];
  const countAsked = () => all().filter(({ state }) => state === 'asked').length;

  function renderRequests() {
    const shown = all().map((request) => (request.friend ? { ...request, person: request.friend } : { ...request, place: servers.get(request.server), person: personOf(request) })).filter(({ person }) => person);
    const asked = shown.filter(({ state }) => state === 'asked').length;
    badge(opener, asked, asked === 1 ? 'new request' : 'new requests');
    opener.classList.toggle('busy', !asked && shown.length > 0);
    $('request-empty').hidden = shown.length > 0;
    sync($('request-list'), shown, {
      key: ({ server, member }) => `${server}/${member}`,
      make({ server, member }) {
        const face = button('request-face', '', () => openProfile(member, server));
        const now = () => all().find((one) => one.server === server && one.member === member);
        const accept = button('button button-primary', '', () => {
          if (server === 'friends') return act('friend/again', { friend: member });
          if (now()?.state === 'asked') return answer('accept', { server, member });
          void askMember({ id: server }, { id: member }, { again: true });
        });
        const end = button('button button-secondary', '', () => {
          if (server === 'friends') act('friend/again/end', { friend: member });
          else if (now()) answer('end', { server, member });
        });
        return el('li', 'request', face, el('div', 'request-copy', el('span', 'contact-name'), el('span', 'request-from'), el('span', 'request-state')), el('div', 'request-buttons', accept, end));
      },
      update(node, request) {
        const { person, place, state } = request;
        const [accept, end] = node.lastChild.children;
        paintFace(node.firstChild, { ...person, server: request.server });
        node.firstChild.ariaLabel = `Profile of ${person.name}`;
        setText(node.querySelector('.contact-name'), person.name);
        setText(node.querySelector('.request-from'), request.friend ? 'From your private chats' : [person.username && `@${person.username}`, place.name].filter(Boolean).join(' · '));
        setText(node.querySelector('.request-state'), request.friend ? state === 'asked' ? describeEnd(person) : person.heard ? 'Hasn’t answered yet' : app.status === 'hidden' ? 'Goes out once you stop looking offline' : 'Goes out once you’re both online' : describeRequest(request));
        accept.hidden = state !== 'asked' && !(state === 'failed' && place.befriends && place.state === 'online');
        setText(accept, state === 'asked' ? 'Accept' : 'Try again');
        setText(end, state === 'asked' ? 'Decline' : ['asking', 'waiting', 'again'].includes(state) ? 'Take back' : over(request) ? 'Close' : 'Stop');
      },
    });
  }

  /** Requests have changed. While they aren't on the screen, bad news shows up in the title bar. */
  function requestsChanged(before) {
    renderRequests();
    if (showsRequests()) return;
    for (const request of requests()) {
      const known = before.find(({ server, member }) => server === request.server && member === request.member);
      const name = personOf(request)?.name;
      if (!name || !over(request) || !known || over(known)) continue;
      say(request.state === 'declined' ? `${name} declined your request.` : `Adding ${name} didn’t work. Your friend requests say why.`);
    }
  }

  // ---- The list ----

  /** A friend in a list: a click opens the chat, a right click the menu. */
  function makeLine(id) {
    const node = button('contact-item friend-item', '', () => openChat(id));
    node.append(el('span', 'contact-avatar', el('span', 'me-face')), el('span', 'contact-copy', el('span', 'contact-name'), el('span', 'contact-status')));
    node.addEventListener('contextmenu', (event) => menu(event, node, id));
    return node;
  }
  /** The right-click menu of a friend, in a list or in a call. There, you have a card too. */
  function menu(event, node, id) {
    const friend = friendOf(chats(), id);
    if (!friend) return;
    const own = id === chats().you;
    openMenu(event, node, own ? 'You' : 'Friend', [{ icon: 'person', label: 'Show profile', action: () => openProfile(id) }, ...own ? [] : [...calls.tools(id), ...actions(friend)]]);
  }
  function fillLine(node, friend, { unread = 0, status = statusOf(friend) } = {}) {
    paintFace(node.querySelector('.me-face'), friend);
    markStatus(node, friend);
    node.classList.toggle('past', Boolean(friend.ended));
    node.classList.toggle('has-unread', unread > 0);
    setText(node.querySelector('.contact-name'), friend.name);
    setText(node.querySelector('.contact-status'), status);
  }

  /** What Tor is doing. Null when everything is fine. */
  function note() {
    const current = chats();
    if ((current.friends.length || current.code) && !isConnected(current)) return torNote(current);
    return app.status === 'hidden' && current.friends.length ? UNSEEN : null;
  }

  function renderList(list, selected) {
    const current = chats();
    const last = new Map(current.channels.map((entry) => [entry.id, entry.last ?? 0]));
    const all = [...current.channels].sort((a, b) => last.get(b.id) - last.get(a.id) || b.id - a.id);
    const past = all.filter(({ ended }) => ended);
    sync(list, [...all.filter(({ ended }) => !ended), ...past.length ? [{ id: 'past' }, ...past] : []], {
      key: (entry) => `friends/${entry.id}`,
      make: ({ id }) => (id === 'past' ? el('li', 'past-label', 'No longer friends') : el('li', '', makeLine(id))),
      update(item, { id, unread }) {
        if (id === 'past') return;
        const node = item.firstChild;
        const friend = friendOf(current, id);
        fillLine(node, friend, { unread, ...friend.ended && describeEnd(friend) === 'No longer friends' && { status: 'You can still read the chat' } });
        badge(node, unread);
        node.classList.toggle('selected', id === selected);
        node.setAttribute('aria-current', String(id === selected));
      },
    });
    const { code } = current;
    setText($('friends-note'), note() ?? '');
    $('friends-note').hidden = !$('friends-note').textContent;
    $('code-note').hidden = !code || code.state === 'failed';
    setText($('code-note-text'), code?.state === 'ready' ? `Your code works until ${clock(code.expires)}.` : 'Getting your code ready…');
  }
  function statusOf(friend) {
    if (friend.ended) return describeEnd(friend);
    if (isTyping(friend.id)) return 'Typing…';
    if (friend.online) return statusText(friend);
    const waiting = friend.waiting - friend.held;
    if (waiting > 0) return `${waiting} ${waiting === 1 ? 'message' : 'messages'} waiting`;
    return friend.held ? `${friend.held} ${friend.held === 1 ? 'message' : 'messages'} in their mailbox` : statusText(friend);
  }

  // ---- Settings ----

  function renderSettings() {
    const current = chats();
    $('tab-friends').hidden = !current;
    if (!current) return;
    const { space, tor, channels, friends, mailbox } = current;
    setText($('mailbox-note'), current.choosing ? 'Getting ready…' : !mailbox ? 'You have none.' : mailbox.state === 'ready' && !mailbox.problem ? `On ${mailbox.name}. It’s ready.` : `On ${mailbox.name}. ${mailbox.problem ?? 'Connecting…'}`);
    setText($('mailbox-choose'), mailbox ? 'Change' : 'Choose');
    $('mailbox-choose').disabled = current.choosing;
    setText($('space-used'), `${describeSize(space.used)} of ${describeSize(space.limit)} used${space.free === null ? '' : `, ${describeSize(space.free)} free on the drive`}. When the space is used up, the oldest files are deleted first. Messages always stay.`);
    sync($('space-choices'), space.choices, {
      key: (size) => size,
      make: (size) => {
        const chip = button('chip-button', describeSize(size), () => { ask('friends/limit', { limit: size }).catch(complain); });
        chip.setAttribute('role', 'radio');
        return chip;
      },
      update(chip, size) {
        chip.classList.toggle('active', size === space.limit);
        chip.setAttribute('aria-checked', String(size === space.limit));
        chip.disabled = !channels.length;
      },
    });
    blocking.render($('blocked-list'), $('blocked-empty'));
    setText($('tor-state'), !friends.length && tor.state === 'stopped' ? 'Starts when you add a friend' : torNote(current) ?? 'Connected');
  }

  $('add-friend').addEventListener('click', add);
  const chooseMailbox = () => mailboxDialog([...servers.values()], chats().mailbox, { hidden: app.status === 'hidden' });
  $('mailbox-choose').addEventListener('click', chooseMailbox);
  $('code-note-show').addEventListener('click', add);

  return {
    add, endButtons, countAsked, chooseMailbox, actions, memberActions, showWords, wordsDiffer, renderList, requestsChanged, renderSettings, menu, makeLine, fillLine, note, isTyping, showsRequests,
    /** News from the local part: keeps the open window and the requests up to date. */
    render() { adding?.show(); if (chats()) renderRequests(); },
    /** Someone used your code. `quiet`: it came from a request, so you may be doing something else by now. */
    befriended({ friend, name, quiet, again }) {
      if (quiet) {
        if (showsRequests() && !all().length) panel.hidePopover();
        return say(again ? `You and ${name} are friends again.` : `${name} is your friend now. Compare your safety words when you can.`);
      }
      if (adding) closeDialog();
      say(`${name} is your friend now.`);
      void added(friend);
    },
  };
}

/** What stands under your own message in a private chat. `newest`: nothing newer of yours has the same state. */
export function describeDelivery(message, friend, { newest, transfer }) {
  if (message.state === 'refused') return { text: `${friend.name}’s CaelisLux couldn’t take this message.`, problem: true };
  if (message.state === 'unsent') return { text: 'Not sent', problem: true };
  if (message.state === 'cut') return { text: 'Delivered, but not all files', problem: true };
  const files = message.files?.length > 0;
  const until = isUnseen(friend) ? 'until you stop looking offline' : `until ${friend.name} is online`;
  if (message.change) {
    if (friend.edits === false) return { text: `${friend.name} sees the old text until they update CaelisLux` };
    if (friend.online) return { text: 'Sending the change…' };
    if (message.change === 'held') return { text: `The change is in ${friend.name}’s mailbox` };
    return { text: friend.mailbox && !isUnseen(friend) ? `The change waits for ${friend.name} or their mailbox` : friend.mailbox ? `The change waits for ${friend.name}’s mailbox` : `The change waits ${until}` };
  }
  if (message.state === 'arrived') return { text: transfer ? `Sending files… ${transfer} %` : friend.online ? 'Sending files…' : `The files wait ${until}` };
  if (message.state === 'held-part' && !friend.online) return { text: transfer ? `Files go into ${friend.name}’s mailbox… ${transfer} %` : `In ${friend.name}’s mailbox. The files follow` };
  if (message.state === 'held-big' && !friend.online) return { text: `In ${friend.name}’s mailbox. Files over 10 MB wait ${until}` };
  if (!newest && !files) return null;
  if (message.state === 'held' && !friend.online) return { text: `In ${friend.name}’s mailbox` };
  if (message.state.startsWith('held')) return { text: 'Sending…' };
  if (message.state === 'waiting') return { text: friend.online ? 'Sending…' : !friend.mailbox ? `Waits ${until}` : isUnseen(friend) ? `Waits for ${friend.name}’s mailbox` : `Waits for ${friend.name} or their mailbox` };
  return newest ? { text: 'Delivered' } : null;
}

