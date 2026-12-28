import { shorten } from '/shared/text.mjs';
import { attachmentNodes, describeFile } from './attachments.mjs';
import { $, button, clock, dayName, el, icon, say, setText, sync } from './dom.mjs';
import { createInviteCards, plainInvites, readInvites } from './invites.mjs';
import { splitLinks } from './links.mjs';
import { openMenu } from './menu.mjs';
import { accentOf, paintFace, readable } from './pictures.mjs';

const GROUP_MS = 5 * 60_000; // messages of one person within five minutes belong together
const NEAR = 2; // pages that are loaded one after the other to get to a message. One that is further back is opened directly

/**
 * The messages of the open channel. `person(id)` gives { id, name, color, tone, avatar, server, own }. `older(before)` loads
 * earlier messages. `newer(after)` and `around(id)` give those from further back, where `canJump()` says that it's possible,
 * and `newest()` shows the end of the channel again. Messages on their way are "waiting": { nonce, text, files, reply, at, done, problem } and sit at
 * the end until the server has them. `url(file)` gives a file's address, `actions(message)` the entries of its menu.
 * `onLink(href)` is a click on a web address in a message. For invites to servers, `invites` is what createInviteCards() needs.
 * In private chats, `callOf(message)` describes a call, see calls.mjs, and `onCall()` calls back.
 * `delivery(message, { newest, transfer })` says how far your own message is, if that's known: { text, problem }.
 */
export function createMessageView({ person, older, newer, around, canJump, newest, retry, discard, onScroll, url, actions, delivery, beginning, onReply, onPerson, onPicture, onLink, invites, callOf, onCall }) {
  const list = $('message-list');
  const cards = createInviteCards(invites);
  let messages = [];
  let waiting = [];
  let more = false;
  let later = false; // you're far back, and there are newer messages than those that are loaded
  let missed = []; // what arrived meanwhile
  let newAfter = null; // the "New" line stands after this message
  let readAll = false; // whether the reader has seen everything since then
  let loading = false;
  let fresh = false; // new messages glide in, those that were already there don't
  let atBottom = true;
  let shown = 0; // changes with every channel, so late answers for the last one are dropped
  const keys = new Map(); // a message that was waiting keeps its element when it arrives
  const shownBy = new WeakMap(); // element -> the message it shows
  const opened = new Set(); // messages of people you've blocked that you've looked at anyway
  const transfers = new Map(); // message -> how much of its files is there, in percent

  const isHidden = ({ id, from }) => !opened.has(id) && person(from).blocked === true;
  /** Shows messages of someone you've blocked, until you look at something else. */
  function unhide(ids) {
    for (const id of ids) opened.add(id);
    fresh = false;
    render({ stick: false });
  }

  function items() {
    const result = [];
    if (!more) result.push({ key: 'beginning', kind: 'beginning' });
    let previous = null;
    let marked = false; // whether the "New" line is there
    const add = (key, message) => {
      const day = new Date(message.at).toDateString();
      // Named after its message, because a day can come twice when a server's clock was set back.
      if (day !== previous?.day) result.push({ key: `day ${key}`, kind: 'day', at: message.at });
      const hidden = isHidden(message);
      const startsNew = newAfter !== null && !hidden && message.id > newAfter && !marked;
      if (startsNew) marked = Boolean(result.push({ key: 'new', kind: 'new' }));
      if (hidden) {
        if (result.at(-1)?.kind === 'hidden') result.at(-1).messages.push(message);
        else result.push({ key: `hidden ${key}`, kind: 'hidden', messages: [message] });
        previous = { ...message, day, from: null };
        return;
      }
      if (message.call) {
        result.push({ key, kind: 'call', message });
        previous = { ...message, day, from: null };
        return;
      }
      const grouped = previous?.day === day && !startsNew && previous.from === message.from && message.at - previous.at < GROUP_MS;
      result.push({ key, kind: 'message', message, grouped });
      previous = { ...message, day };
    };
    for (const message of messages) add(keys.get(message.id) ?? `m${message.id}`, message);
    if (!later) for (const entry of waiting) add(`w${entry.nonce}`, entry);
    // Your last messages say how far they are: the newest with each state is enough.
    const states = new Set();
    for (const item of result.filter(({ kind }) => kind === 'message').reverse()) {
      if (!item.message.state || !person(item.message.from).own) break;
      item.newest = !states.has(item.message.state);
      states.add(item.message.state);
    }
    return result;
  }

  function make({ kind, message, key }) {
    if (kind === 'hidden') {
      return el('p', 'hidden-messages', el('span'), button('text-button', 'Show', () => unhide(items().find((item) => item.key === key)?.messages.map(({ id }) => id) ?? [])));
    }
    if (kind === 'beginning') return el('p', 'beginning', beginning());
    if (kind === 'call') {
      const again = button('text-button call-again', 'Call back', onCall);
      const node = el('article', fresh ? 'message call-line fresh' : 'message call-line', el('span', 'call-symbol', icon('phone')), el('div', 'call-text', el('strong'), el('span')), el('time'), again);
      node.tabIndex = -1;
      return node;
    }
    if (kind !== 'message') return el('div', kind === 'new' ? 'divider new' : 'divider', kind === 'new' ? 'New' : '');
    const more = button('message-more', '', (event) => menu(event, node, more));
    more.append(icon('more'));
    Object.assign(more, { ariaLabel: 'Message options', title: 'Message options', tabIndex: -1 });
    const words = el('span', 'message-words');
    words.dir = 'auto';
    const changed = el('span', 'message-edited', ' edited');
    const parts = [el('div', 'message-meta', el('span', 'message-author'), el('span', 'message-username'), el('time')), el('div', 'message-files'), el('div', 'message-text', words, changed), el('div', 'message-invites'), more];
    if (!person(message.from).own) {
      const face = button('contact-avatar message-avatar', '', () => onPerson(message.from));
      face.tabIndex = -1;
      parts.unshift(face);
      parts[1].firstChild.addEventListener('click', () => onPerson(message.from));
    }
    const node = el('article', fresh ? 'message fresh' : 'message', ...parts);
    node.tabIndex = -1;
    return node;
  }

  const quotedText = ({ text, file }) => plainInvites(text) || (file ? describeFile(file) : '');
  /** What this message replies to. It leads there, unless that message was deleted. */
  function quote({ reply }) {
    const gone = !reply.from;
    const node = el(gone ? 'span' : 'button', 'message-quote');
    if (gone) return node.append('Deleted message'), node;
    node.type = 'button';
    node.dataset.target = reply.id;
    if (isHidden(reply)) {
      node.dataset.hidden = '';
      node.append(el('span', 'quote-text', 'Blocked message'));
    } else node.append(el('span', 'quote-author'), el('span', 'quote-text', quotedText(reply)));
    node.addEventListener('click', () => void reveal(reply.id));
    return node;
  }

  const written = new WeakMap(); // the element with a message's words -> its text as it was sent
  /** Something in a text that leads somewhere. It has no href: then the browser has nothing to open by itself, with whatever key or mouse button, and the question always comes first. */
  function makeLink(text, title, go) {
    const link = el('a', 'message-link', text);
    link.setAttribute('role', 'link');
    Object.assign(link, { tabIndex: 0, title });
    link.addEventListener('click', go);
    link.addEventListener('keydown', (event) => { if (event.key === 'Enter') go(); });
    return link;
  }
  /** The text of a message, with its web addresses as links, and with cards for its invites. Tells whether there are words beside those. */
  function fillWords(node, area, text) {
    if (written.get(node) !== text) {
      written.set(node, text);
      const { lines, cards: found } = readInvites(text);
      node.replaceChildren(...lines.flatMap((parts, index) => [...index ? ['\n'] : [], ...parts.flatMap((part) => (typeof part !== 'string' ? [makeLink(part.text, part.text, () => invites.onJoin(part))]
        : splitLinks(part).map((piece) => (typeof piece === 'string' ? piece : makeLink(piece.text, piece.href, () => onLink(piece.href))))))]));
      node.normalize();
      cards.fill(area, found);
    }
    return node.childNodes.length > 0;
  }

  function fillFiles(node, message) {
    const files = message.files ?? [];
    const area = node.querySelector('.message-files');
    // Rebuilt only when something else is shown, so a video keeps playing and a picture doesn't flicker.
    const mark = files.map((file) => (file.kind === 'picture' ? url(file) : `${file.id ?? 'waiting'} ${file.missing ?? ''}`)).join();
    if (area.dataset.shows === mark) return;
    area.dataset.shows = mark;
    area.replaceChildren(...attachmentNodes(files, { url, server: person(message.from).server, open: (picture, number) => onPicture(shownBy.get(node), number) }));
  }

  function fillProgress(node, message) {
    const uploading = message.nonce && message.files?.length && !message.problem;
    let bar = node.querySelector('.message-progress');
    if (!uploading) { bar?.remove(); return; }
    if (!bar) {
      bar = el('div', 'message-progress', el('span'), button('text-button', 'Cancel', () => discard(shownBy.get(node).nonce)));
      node.append(bar);
    }
    setText(bar.firstChild, message.done ? `Sending… ${Math.floor(message.done * 100)} %` : 'Sending…');
  }

  function fillDelivery(node, message, newest) {
    const news = message.state && person(message.from).own ? delivery(message, { newest, transfer: transfers.get(message.id) }) : null;
    let line = node.querySelector('.message-delivery');
    if (!news) return line?.remove();
    if (!line) node.append(line = el('div', 'message-delivery'));
    line.classList.toggle('problem', Boolean(news.problem));
    setText(line, news.text);
  }

  /** How far a file of someone else is. */
  function fillComing(node, message) {
    const percent = transfers.get(message.id);
    const next = message.files?.some((file) => file.missing === 'coming') && percent !== undefined && !person(message.from).own ? node.querySelector('.file-card.missing .file-status') : null;
    if (next) setText(next, `On its way… ${percent} %`);
  }

  /** What is kept of a call with a friend. */
  function updateCall(node, message) {
    shownBy.set(node, message);
    const { title, detail, missed } = callOf(message);
    const time = node.querySelector('time');
    setText(node.querySelector('strong'), title);
    setText(node.querySelector('.call-text span'), detail);
    setText(time, clock(message.at));
    time.dateTime = new Date(message.at).toISOString();
    time.title = new Date(message.at).toLocaleString();
    node.classList.toggle('missed', missed);
    node.querySelector('.call-again').hidden = !missed;
  }

  function update(node, { kind, at, message, messages: hidden, grouped, newest }) {
    if (kind === 'day') setText(node, dayName(at));
    if (kind === 'hidden') setText(node.firstChild, hidden.length === 1 ? 'Blocked message' : `${hidden.length} blocked messages`);
    if (kind === 'call') return updateCall(node, message);
    if (kind !== 'message') return;
    shownBy.set(node, message);
    const who = person(message.from);
    const { name, own } = who;
    node.classList.toggle('outgoing', own);
    node.classList.toggle('incoming', !own);
    node.classList.toggle('grouped', grouped);
    node.classList.toggle('waiting', Boolean(message.nonce) && !message.problem);
    node.classList.toggle('failed', Boolean(message.problem));
    const author = node.querySelector('.message-author');
    setText(author, own ? 'You' : name);
    author.style.color = own ? '' : readable(who.tone ?? accentOf(who));
    author.title = !own && who.username ? `@${who.username}` : '';
    const username = node.querySelector('.message-username');
    setText(username, `@${who.username}`);
    username.hidden = own || !who.shared;
    const avatar = node.querySelector('.message-avatar');
    if (avatar) {
      paintFace(avatar, who);
      avatar.ariaLabel = `Profile of ${who.label}`;
    }
    const time = node.querySelector('time');
    setText(time, clock(message.at));
    time.dateTime = new Date(message.at).toISOString();
    time.title = new Date(message.at).toLocaleString();
    const bubble = node.querySelector('.message-text');
    const wordy = fillWords(bubble.querySelector('.message-words'), node.querySelector('.message-invites'), message.text);
    const changed = bubble.querySelector('.message-edited');
    changed.hidden = !message.edited || !wordy;
    changed.title = message.edited ? `Changed ${new Date(message.edited).toLocaleString()}` : '';
    bubble.hidden = !wordy && !message.reply;
    const quoted = bubble.querySelector('.message-quote');
    if (!message.reply) quoted?.remove();
    else if (!quoted || Boolean(quoted.dataset.target) !== Boolean(message.reply.from) || ('hidden' in quoted.dataset) !== Boolean(message.reply.from && isHidden(message.reply))) {
      quoted?.remove();
      bubble.prepend(quote(message));
    }
    const quotedAuthor = bubble.querySelector('.quote-author');
    if (quotedAuthor) {
      const other = person(message.reply.from);
      setText(quotedAuthor, other.own ? 'You' : other.label);
      setText(bubble.querySelector('.quote-text'), quotedText(message.reply));
    }
    fillFiles(node, message);
    fillProgress(node, message);
    fillDelivery(node, message, newest === true);
    fillComing(node, message);
    node.querySelector('.message-more').hidden = Boolean(message.nonce);
    const problem = node.querySelector('.message-problem');
    if (!message.problem) problem?.remove();
    else if (problem) setText(problem.firstChild, message.problem);
    else node.append(el('div', 'message-problem', el('span', '', message.problem), button('text-button', 'Send again', () => retry(message.nonce)), button('text-button', 'Remove', () => discard(message.nonce))));
  }

  function menu(event, node, focus = node) {
    const message = shownBy.get(node);
    if (message.nonce) return;
    openMenu(event, node, 'Message', actions(message, node, event.target.closest?.('.image-open')), { focus });
  }

  const toBottom = () => list.scrollTo({ top: list.scrollHeight, behavior: 'instant' });

  /** Glides down when it isn't far, so nobody has to watch a whole week of messages fly by. */
  function jumpDown() {
    if (later) return newest();
    const far = list.scrollHeight - list.scrollTop > 4 * list.clientHeight;
    if (!far && !matchMedia('(prefers-reduced-motion: reduce)').matches) list.scrollTo({ top: list.scrollHeight, behavior: 'smooth' });
    else { toBottom(); look(); }
  }

  function render({ stick = atBottom && !later } = {}) {
    const empty = !messages.length && (later || !waiting.length);
    list.hidden = empty;
    if (empty) list.replaceChildren();
    else sync(list, items(), { key: (item) => item.key, make, update });
    if (stick) toBottom();
    look();
  }

  async function loadOlder() {
    if (!more || loading || !messages.length) return;
    loading = true;
    const turn = shown;
    try {
      const page = await older(messages[0].id);
      if (turn !== shown) return;
      const fromBottom = list.scrollHeight - list.scrollTop;
      messages = [...page.messages, ...messages];
      more = page.more;
      fresh = false;
      render({ stick: false });
      list.scrollTo({ top: list.scrollHeight - fromBottom, behavior: 'instant' });
    } catch { /* The note above the chat says when the connection is gone. Scrolling up tries again. */ } finally {
      if (turn === shown) loading = false;
    }
    if (turn === shown) look();
  }

  /** The same downwards, when you're far back. At the end, new messages appear by themselves again. */
  async function loadNewer() {
    if (!later || loading || !messages.length) return;
    loading = true;
    const turn = shown;
    try {
      const page = await newer(messages.at(-1).id);
      if (turn !== shown) return;
      messages = [...messages, ...page.messages];
      later = page.later;
      if (!later) {
        for (const message of missed) insert(message);
        missed = [];
      }
      fresh = false;
      render({ stick: false });
    } catch { /* As above. */ } finally {
      if (turn === shown) loading = false;
    }
    if (turn === shown) look();
  }

  /** Opens the messages around one that is far back, in place of those that are shown. False: it isn't there any more. */
  async function openAround(id) {
    const turn = shown;
    const page = await around(id);
    if (turn !== shown) return true;
    if (!page.messages.some((message) => message.id === id)) return false;
    shown++;
    loading = false;
    messages = [...page.messages];
    ({ more, later } = page);
    missed = [];
    fresh = false;
    list.replaceChildren();
    loading = true; // nothing more is loaded before the list is in its place
    render({ stick: false });
    nodeOf(id)?.scrollIntoView({ block: 'center', behavior: 'instant' });
    loading = false;
    look();
    return true;
  }
  const nodeOf = (id) => list.children[items().findIndex(({ message }) => message?.id === id)] ?? null;

  /** Goes to a message and makes it glow for a moment. One that isn't loaded yet is loaded first. */
  async function reveal(id) {
    const isLoaded = () => messages.some((message) => message.id === id);
    const turn = shown;
    const jump = canJump();
    let still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (let pages = 0; pages < (jump ? NEAR : 20) && more && messages.length && messages[0].id > id; pages++) {
      const [before] = messages;
      await loadOlder();
      if (turn !== shown) return;
      if (messages[0] === before) break; // no connection
    }
    if (!isLoaded() && jump) {
      try { if (!await openAround(id)) return say('This message was deleted.'); } catch (error) { return say(error.message); }
      if (!isLoaded()) return; // something else was opened meanwhile
      still = true;
    }
    const hidden = items().find((item) => item.kind === 'hidden' && item.messages.some((message) => message.id === id));
    if (hidden) unhide(hidden.messages.map((message) => message.id));
    const node = nodeOf(id);
    if (!node) return say(more && !jump ? 'This message is too far back.' : 'This message was deleted.');
    node.scrollIntoView({ block: 'center', behavior: still ? 'instant' : 'smooth' });
    node.focus({ preventScroll: true });
    node.classList.remove('highlight');
    void node.offsetWidth; // starts the animation again
    node.classList.add('highlight');
    setTimeout(() => node.classList.remove('highlight'), 1700);
  }

  /** Where is the reader? Loads more near the top and offers a way back down. */
  function look() {
    if (list.hidden) { $('jump-button').hidden = true; return; }
    const below = list.scrollHeight - list.scrollTop - list.clientHeight;
    atBottom = below < 60;
    $('jump-button').hidden = below < 700 && !later;
    if (list.scrollTop < 200 && list.clientHeight) void loadOlder();
    if (later && below < 200 && list.clientHeight) void loadNewer();
    onScroll();
  }

  const messageAt = (event) => event.target.closest?.('.message');
  list.addEventListener('contextmenu', (event) => {
    const node = messageAt(event);
    if (node && !event.target.closest('video')) menu(event, node);
  });
  list.addEventListener('dblclick', (event) => {
    const node = messageAt(event);
    if (!node || event.target.closest('button, a, video, .file-card') || shownBy.get(node).nonce || shownBy.get(node).call) return;
    getSelection()?.removeAllRanges();
    onReply(shownBy.get(node));
  });
  // With the keyboard: up and down go from message to message, Enter opens the menu.
  list.addEventListener('keydown', (event) => {
    const node = messageAt(event);
    const step = { ArrowUp: -1, ArrowDown: 1 }[event.key];
    if (step && (event.target === list || event.target === node)) {
      const all = [...list.querySelectorAll('.message')];
      const next = node ? all[all.indexOf(node) + step] : all.at(-1);
      event.preventDefault();
      next?.focus();
    } else if (event.key === 'Enter' && event.target === node) menu(event, node);
  });
  list.addEventListener('scroll', look, { passive: true });
  new ResizeObserver(() => { if (atBottom && !later) toBottom(); }).observe(list);
  $('jump-button').addEventListener('click', jumpDown);
  // When the message box loses the focus, its hint folds away and everything above moves down. A button pressed
  // in that moment would slip away from under the pointer, so these buttons and links leave the focus where it is.
  for (const area of [list, $('jump-button')]) area.addEventListener('mousedown', (event) => { if (event.target.closest('button, a')) event.preventDefault(); });

  function insert(message) {
    if (messages.some((known) => known.id === message.id)) return;
    messages.push(message);
    messages.sort((a, b) => a.id - b.id);
  }

  /** After a lost connection: loads what you're looking at again, because something of it may be changed or deleted. */
  async function refetch() {
    const top = list.getBoundingClientRect().top;
    const node = [...list.querySelectorAll('.message')].find((one) => one.getBoundingClientRect().bottom > top + list.clientHeight / 2);
    const id = node && shownBy.get(node).id;
    if (!id) return newest();
    const offset = node.getBoundingClientRect().top;
    try { if (!await openAround(id)) return newest(); } catch { return; } // the next connection tries again
    const again = nodeOf(id);
    if (again) list.scrollBy({ top: again.getBoundingClientRect().top - offset, behavior: 'instant' });
  }

  /** Deletes messages here, and shows in quotes of them that they are gone. A quote also has the ID and the author. */
  function drop(isGone) {
    [messages, missed] = [messages, missed].map((all) => all.filter((message) => !isGone(message)).map((message) => (message.reply && isGone(message.reply) ? { ...message, reply: { id: message.reply.id } } : message)));
    fresh = false;
    render();
  }

  return {
    get atBottom() { return atBottom && !later && !list.hidden; },
    /** Whether you're far back, and the newest messages aren't loaded. */
    get isBack() { return later; },
    reveal,
    get lastId() { return messages.at(-1)?.id ?? 0; },
    /** All messages that are loaded and that you want to see, for the picture viewer. */
    get messages() { return messages.filter((message) => !isHidden(message)); },
    /** Shows a channel. `readUpTo` is where the reader stopped, or null when nothing is new. */
    show(page, { readUpTo = null, waiting: onTheWay = [] } = {}) {
      shown++;
      loading = false;
      keys.clear();
      opened.clear();
      messages = [...page.messages];
      more = page.more;
      later = false;
      missed = [];
      waiting = onTheWay;
      transfers.clear();
      newAfter = readUpTo;
      readAll = false;
      list.replaceChildren();
      fresh = false;
      render({ stick: true });
      const line = list.querySelector('.divider.new');
      // With many new messages, reading starts at the first of them.
      if (line && line.offsetTop < list.scrollTop) list.scrollTo({ top: line.offsetTop - 40, behavior: 'instant' });
    },
    /** The channel again after a lost connection. What was loaded stays when it still fits. */
    replace(page) {
      if (later) return void refetch();
      const first = page.messages[0]?.id;
      if (!page.more || !messages.length || first > messages.at(-1).id) {
        messages = [...page.messages];
        more = page.more;
      } else messages = [...messages.filter((message) => message.id < first), ...page.messages];
      fresh = false;
      render();
    },
    /** `seen`: the reader is looking. If not, a line marks where the new ones begin. */
    add(message, { nonce = null, seen = true } = {}) {
      if (later) {
        missed = [...missed.slice(-99), message];
        return;
      }
      fresh = true;
      if (nonce) {
        keys.set(message.id, `w${nonce}`);
        newAfter = null;
      } else if (seen) readAll = true;
      else if (newAfter === null || readAll) {
        newAfter = messages.at(-1)?.id ?? 0;
        readAll = false;
      }
      insert(message);
      render({ stick: atBottom || Boolean(nonce) });
    },
    /** A message has a new text, or a private one is further on its way, or one of its files is there. Quotes of it change too. */
    change(message) {
      const quoted = (one) => one.reply?.id === message.id && one.reply.from !== undefined;
      if (![...messages, ...missed].some((one) => one.id === message.id || quoted(one))) return;
      if (!message.files?.some((file) => file.missing === 'coming') && message.state !== 'arrived') transfers.delete(message.id);
      [messages, missed] = [messages, missed].map((all) => all.map((one) => (one.id === message.id ? message : quoted(one) ? { ...one, reply: { ...one.reply, text: shorten(message.text, 160) } } : one)));
      render();
    },
    /** A file of a private message has come a bit further, in either direction. */
    setTransfer(id, done, total) {
      transfers.set(id, Math.floor(done / total * 100));
      if (messages.some((message) => message.id === id)) render();
    },
    /** The reader is at the end and looking. What comes while they're away gets a new line. */
    caughtUp() { readAll = true; },
    remove(id) { drop((message) => message.id === id); },
    removeFrom(member) { drop((message) => message.from === member); },
    /** A file of this waiting message has come a bit further. */
    showProgress(entry) {
      const node = [...list.children].find((other) => other.dataset.key === `w${entry.nonce}`);
      if (node) fillProgress(node, entry);
    },
    setWaiting(entries, { jump = false } = {}) {
      waiting = entries;
      fresh = jump;
      render({ stick: !later && (atBottom || jump) });
    },
    /** Names or colours changed. */
    refresh() { if (!list.hidden) render(); },
    /** Your servers have changed, and the cards of invites say whether you're on one. */
    refreshInvites() { cards.refresh(list); },
    /** How many people are on the server of an invite. */
    hearInvite(news) { cards.hear(list, news); },
    clear() {
      shown++;
      loading = false;
      messages = [];
      waiting = [];
      more = false;
      later = false;
      missed = [];
      list.replaceChildren();
      list.hidden = true;
      $('jump-button').hidden = true;
    },
  };
}
