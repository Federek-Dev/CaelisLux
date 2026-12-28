import { findInvites } from '/shared/link.mjs';
import { ONLY_CALLS } from '/shared/protocol.mjs';
import { button, el, icon, setText } from './dom.mjs';
import { paintServer, serverFace } from './server-picture.mjs';

/**
 * Invite links in messages: a card with the server's name and a button instead of a long line of letters. The card is drawn from
 * the link alone, so the name on it is only what the sender's link says, except for servers you're on. Joining comes after
 * joinDialog() in dialogs.mjs. How many people are there comes later: the app asks the server through Tor, see lib/peeks.mjs.
 */

const MOST = 3; // cards for one message. Further links stay in its text
const CUT = /caelislux:\/\/join\/[\w-]{20,}(?:\/[\w-]*)?…?/g; // also one of which only the beginning is left

const nameOf = ({ about }) => (about ? `Invite to “${about.name}”` : 'Invite to a server');

/**
 * Takes the invites out of a message: { lines, cards }. `cards` are { link, invite }, and `lines` what is left of the text: each a
 * list of strings and { text, link, invite }. A link that ends its line goes to its card, and one within a sentence is named there.
 */
export function readInvites(text) {
  const cards = [];
  const lines = [];
  for (const line of text.split('\n')) {
    const found = findInvites(line);
    if (!found.length) { lines.push([line]); continue; }
    for (const { link, invite } of found) if (cards.length < MOST && !cards.some((card) => card.link === link)) cards.push({ link, invite });
    const parts = [];
    let at = 0;
    for (const { index, link, invite } of found) {
      const end = index + link.length;
      const goes = !line.slice(end).trim() && cards.some((card) => card.link === link);
      const before = line.slice(at, index);
      if (goes ? before.trim() : before) parts.push(goes ? before.trimEnd() : before);
      if (!goes) parts.push({ text: nameOf(invite), link, invite });
      at = goes ? line.length : end;
    }
    if (at < line.length) parts.push(line.slice(at));
    if (parts.length) lines.push(parts);
  }
  const isEmpty = (parts) => parts.length === 1 && typeof parts[0] === 'string' && !parts[0].trim();
  if (cards.length) {
    while (lines.length && isEmpty(lines[0])) lines.shift();
    while (lines.length && isEmpty(lines.at(-1))) lines.pop();
  }
  return { lines, cards };
}

/** A text in which invites are only named: for quotes, search results and the like. */
export const plainInvites = (text) => (text.includes('caelislux://') ? text.replace(CUT, (link) => { const [found] = findInvites(link); return found ? nameOf(found.invite) : 'Invite to a server'; }) : text);

/** The link, when a message is nothing else. */
export function onlyInvite(text) {
  const { lines, cards } = readInvites(text);
  return cards.length === 1 && !lines.length ? cards[0].link : null;
}

const until = (time) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/**
 * What the card of an invite says: { calls, name, detail, people, until, label, join }. `server` is yours of that ID, if you're on it.
 * Otherwise, `news` is what the server has said about this invite, or null. `people` is { members, online }, or null when that isn't known.
 */
export function describeInvite({ about }, server, news = null, now = Date.now()) {
  const calls = server ? server.only === true : about?.only === ONLY_CALLS;
  const look = { calls, name: server?.name ?? about?.name ?? 'A CaelisLux server', people: null, until: null, label: null, join: false };
  if (server?.deleted) return { ...look, detail: 'This server was deleted.' };
  if (server?.state === 'waiting') return { ...look, detail: 'You’ve asked to join. The owner or an admin has to say yes first.' };
  if (server && !server.declined && server.state !== 'refused') {
    // The link may know a new address of it.
    if (server.state === 'offline' && !server.hosted) return { ...look, detail: 'You’re on this server, but it isn’t there right now.', label: 'Try this link', join: true };
    // On a server for calls, members don't learn about each other.
    if (!calls && server.state === 'online') look.people = { members: server.members.length, online: server.members.filter(({ online }) => online).length };
    return { ...look, detail: calls ? 'You’re on it. Calls with friends there can go through it.' : 'You’re on this server.', label: calls ? null : 'Open' };
  }
  if (about?.expires && about.expires <= now) return { ...look, detail: 'This invite has expired. Ask for a new one.' };
  if (news?.gone) return { ...look, detail: 'This invite doesn’t work any more. Ask for a new one.' };
  return { ...look, people: news, detail: calls ? 'No channels, and nobody can write to you there.' : news ? null : about ? 'Join to see its channels.' : 'The link doesn’t say what it’s called.',
    until: about?.expires ? `Works until ${until(about.expires)}` : null, label: 'Join', join: true };
}

const number = (value) => value.toLocaleString('en');

/**
 * `servers` are those in your list. `onJoin({ link, invite })` asks before joining, `onOpen(id)` shows a server you're on, and
 * `onSeen(link)` hears of an invite that is on the screen.
 */
export function createInviteCards({ servers, onJoin, onOpen, onSeen }) {
  const shown = new WeakMap(); // the element of a card -> { link, invite }
  const heard = new Map(); // 'server code' -> what the server said about this invite: { members, online } or { gone }
  const keyOf = ({ serverId, code }) => `${serverId} ${code}`;
  // Nobody hears of an invite that you haven't scrolled to.
  const eye = new IntersectionObserver((entries) => {
    for (const { isIntersecting, target } of entries) if (isIntersecting && shown.has(target)) onSeen(shown.get(target).link);
  });

  function make(card) {
    const act = button('button button-primary', '', () => {
      const { invite } = shown.get(node);
      const { join, label } = describeInvite(invite, servers.get(invite.serverId), heard.get(keyOf(invite)));
      if (join) onJoin(shown.get(node));
      else if (label) onOpen(invite.serverId);
      else paint(node); // it has expired meanwhile
    });
    const node = el('section', 'invite-card', el('p', 'invite-kind', icon('invite'), el('span')),
      el('div', 'invite-main', serverFace(), el('div', 'invite-copy', el('strong', 'invite-name'), el('span', 'invite-detail'), el('span', 'invite-people', el('span', 'invite-online'), el('span', 'invite-members')), el('span', 'invite-until')), act));
    shown.set(node, card);
    eye.observe(node);
    return node;
  }

  function paint(node) {
    const { invite } = shown.get(node);
    const server = servers.get(invite.serverId);
    const { calls, name, detail, people, until: end, label, join } = describeInvite(invite, server, heard.get(keyOf(invite)));
    const kind = calls ? 'Invite to a server only for calls' : 'Invite to a server';
    setText(node.querySelector('.invite-kind span'), kind);
    const symbol = `#i-${calls ? 'phone' : 'server'}`;
    const use = node.querySelector('.invite-kind use');
    if (use.getAttribute('href') !== symbol) use.setAttribute('href', symbol);
    node.ariaLabel = `${kind}: ${name}`;
    paintServer(node.querySelector('.server-face'), server ?? { id: invite.serverId, name, picture: null });
    for (const [part, text] of [['name', name], ['detail', detail ?? ''], ['until', end ?? ''], ['online', people ? `${number(people.online)} online` : ''], ['members', people ? `${number(people.members)} ${people.members === 1 ? 'member' : 'members'}` : '']]) setText(node.querySelector(`.invite-${part}`), text);
    node.querySelector('.invite-people').hidden = !people;
    node.querySelector('.invite-name').title = name;
    const act = node.querySelector('.button');
    act.hidden = !label;
    act.className = `button ${join ? 'button-primary' : 'button-secondary'}`;
    setText(act, label ?? '');
    act.ariaLabel = label === 'Try this link' ? `Try this link for ${name}` : `${label} ${name}`;
  }

  return {
    /** Puts the cards of a message into `area`. Those that are there already stay. */
    fill(area, cards) {
      const mark = cards.map(({ link }) => link).join(' ');
      if ((area.dataset.shows ?? '') !== mark) {
        area.dataset.shows = mark;
        area.replaceChildren(...cards.map(make));
      }
      for (const node of area.children) paint(node);
    },
    /** What a server said about an invite: { server, code, members, online } or { server, code, gone }. */
    hear(list, { server, code, ...news }) {
      heard.set(keyOf({ serverId: server, code }), news);
      this.refresh(list);
    },
    /** One of your servers has changed, or you've joined one. */
    refresh(list) { for (const node of list.querySelectorAll('.invite-card')) paint(node); },
  };
}
