import { givesAll } from '/shared/access.mjs';
import { ask } from './api.mjs';
import { askDialog, confirmDialog } from './dialogs.mjs';
import { $, button, complain, el, icon, say, setText, sync } from './dom.mjs';
import { fullName, rolesOf, showNumber } from './names.mjs';
import { accentOf, mediaUrl, paintFace } from './pictures.mjs';
import { isAdmin, isOwner, may, outranks } from './rights.mjs';
import { canGive, dot } from './roles.mjs';
import { statusText } from './status.mjs';
import { DESIGNS } from '/shared/text.mjs';

/** Profile cards, and what the owner, admins and people with a role for it can do with members. */

export const ROLES = { owner: 'Owner', admin: 'Admin' };

/** Copies an ID. `done` shows that it worked. */
async function copyNumber(number, done = () => say('The ID was copied.')) {
  try {
    await navigator.clipboard.writeText(String(number));
    done();
  } catch { complain('Copying didn’t work. The ID is in the profile.'); }
}

/** Gives a card someone's own colour and the design of their profile. */
export function paintDesign(node, person) {
  node.style.setProperty('--person', accentOf(person));
  for (const design of DESIGNS) node.classList.toggle(`design-${design}`, design === (person.design ?? 'glow'));
}

/** A profile as others see it. paint({ id, number, name, username, color, avatar, server, design, banner, bio, status, online, role, roles }) */
export function createCard() {
  const banner = el('div', 'card-banner');
  const face = el('span', 'contact-avatar card-face');
  const name = el('h3', 'card-name');
  const role = el('span', 'card-role');
  const username = el('p', 'card-username');
  let digits = null;
  const number = button('card-number', '', () => copyNumber(digits, () => {
    number.textContent = 'Copied';
    setTimeout(() => { number.textContent = `ID ${showNumber(digits)}`; }, 1500);
  }));
  number.title = 'The ID on this server. It never changes, whatever name someone takes. Click to copy it.';
  const roles = Object.assign(el('ul', 'card-roles'), { ariaLabel: 'Roles' });
  const status = el('p', 'card-status');
  const bio = el('p', 'card-bio');
  bio.dir = 'auto';
  const node = el('div', 'person-card', banner, el('div', 'card-body', face, el('div', 'card-heading', name, role), el('div', 'card-ids', username, number), status, roles, bio));
  return {
    node,
    paint(person) {
      paintDesign(node, person);
      const address = person.bannerUrl ?? (person.banner ? mediaUrl(person.server, person.banner) : null);
      banner.classList.toggle('has-picture', Boolean(address));
      // Always a new element. The one from before would show the last person's banner until this one is there.
      if (!address) banner.replaceChildren();
      else if (banner.firstChild?.getAttribute('src') !== address) banner.replaceChildren(Object.assign(el('img'), { alt: '', draggable: false, src: address }));
      paintFace(face, person);
      face.classList.toggle('online', person.online === true);
      setText(name, person.name);
      setText(role, ROLES[person.role] ?? '');
      role.hidden = !ROLES[person.role];
      setText(username, `@${person.username}`);
      username.hidden = !person.username;
      digits = person.number ?? null;
      setText(number, digits ? `ID ${showNumber(digits)}` : '');
      number.hidden = !digits;
      setText(status, person.status);
      status.hidden = !person.status;
      roles.hidden = !person.roles?.length;
      sync(roles, person.roles ?? [], { key: ({ id }) => id, make: () => el('li'), update: (item, one) => item.replaceChildren(dot(one), el('span', '', one.name)) });
      setText(bio, person.bio ?? '');
      bio.hidden = !person.bio;
    },
  };
}

const find = (server, id) => server.members.find((member) => member.id === id);

/** Keeps someone from coming back. `left`: they aren't on the server any more. */
function banDialog(server, member, { left = false } = {}) {
  const wipe = Object.assign(el('input'), { type: 'checkbox' });
  const links = Object.assign(el('input'), { type: 'checkbox', checked: true });
  // Someone with a role doesn't see the links of others, and deletes messages only where they can do that anyway.
  const admin = isAdmin(server);
  const wipes = !server.only && (admin || server.channels.some(({ moderates }) => moderates));
  confirmDialog(`Ban ${fullName(member)}?`, `${left ? 'They' : 'They are kicked and'} can’t come back until you lift the ban. You find banned people in the server settings.`, 'Ban', async () => {
    await ask('member/ban', { server: server.id, member: member.id, messages: wipe.checked, link: links.checked });
    let note = '';
    try {
      const { invites } = admin && links.checked ? await ask('invite/list', { server: server.id }) : { invites: [] };
      for (const invite of invites) await ask('invite/revoke', { server: server.id, invite: invite.id });
    } catch { note = ' The invite links are still open.'; }
    say(`${member.name} was banned.${note}`);
  }, wipes ? el('label', 'dialog-check', wipe, el('span', '', admin ? 'Also delete everything they wrote here' : 'Also delete what they wrote in the channels where you can delete messages')) : null,
  el('label', 'dialog-check', links, el('span', '', admin ? 'Also remove all open invite links. With one of them, they could come back under a new account.' : 'Also remove the invite link they came with. With it, they could come back under a new account.')));
}

/** What you may do with someone: [{ icon, label, danger, action }]. The server checks it again. */
function powers(server, member) {
  if (!outranks(server, member)) return [];
  const where = { server: server.id, member: member.id };
  const entries = [];
  // Whoever is an admin through a role stops being one without that role.
  if (isOwner(server) && !server.only && !rolesOf(server, member).some(givesAll)) {
    const admin = member.role === 'admin';
    const keepsLinks = !server.powers || server.powers.everyone.includes('invite') || rolesOf(server, member).some(({ powers }) => powers.includes('invite'));
    entries.push({ icon: 'star', label: admin ? 'Remove as admin' : 'Make admin', action: () => (admin
      ? confirmDialog(`Remove ${fullName(member)} as admin?`, keepsLinks ? 'They stay a member.' : 'They stay a member. The invite links they made stop working.', 'Remove as admin', () => ask('member/role', { ...where, role: 'member' }))
      : askDialog(`Make ${fullName(member)} an admin?`, 'Admins can invite people, change and delete channels, delete messages, and kick or ban members.', 'Make admin', () => ask('member/role', { ...where, role: 'admin' }))) });
  }
  if (may(server, 'kick')) entries.push({ icon: 'kick', label: 'Kick', danger: true, action: () => confirmDialog(`Kick ${fullName(member)}?`,
    `They have to leave this server. ${server.only ? 'They' : 'Their messages stay, and they'} can come back with an invite link.`, 'Kick', async () => {
      await ask('member/kick', where);
      say(`${member.name} was kicked.`);
    }) });
  if (may(server, 'ban')) entries.push({ icon: 'ban', label: 'Ban', danger: true, action: () => banDialog(server, member) });
  return entries;
}

/** Leads to the window where someone gets roles, for those who can give them. */
const roleActions = (server, member, giveRoles) => (canGive(server, member) ? [{ icon: 'tag', label: 'Roles', action: () => giveRoles(server, member) }] : []);

/** The right-click menu of a member. */
export const personActions = (server, member, open, friendly, giveRoles, voiced = []) => [{ icon: 'person', label: 'Show profile', action: open }, ...friendly.filter(({ icon: name }) => name !== 'block'),
  ...member.number ? [{ icon: 'copy', label: 'Copy ID', action: () => copyNumber(member.number) }] : [], ...roleActions(server, member, giveRoles), ...voiced, ...friendly.filter(({ icon: name }) => name === 'block'), ...powers(server, member)];

const day = (time) => new Date(time).toLocaleDateString([], { dateStyle: 'medium' });

/** What only the owner and admins see in a profile: what someone was called before, and how they came here. */
function describePast({ names, usernames, banned, invited }) {
  const line = (label, ...content) => el('div', 'past-line', el('dt', '', label), el('dd', '', ...content));
  const earlier = (list, read) => [...list.slice(0, 5).map((one) => Object.assign(el('span', 'past-name', read(one)), { title: `Until ${day(one.until)}` })), list.length > 5 ? `and ${list.length - 5} more` : ''];
  const others = invited?.others.map((other) => `${fullName(other)}${other.banned ? ', banned' : ''}`) ?? [];
  return [el('h4', '', 'Only admins see this'), el('dl', '', ...[
    banned && line('Banned', 'Can’t come back'),
    line('Earlier names', ...names.length ? earlier(names, ({ name }) => name) : ['None']),
    usernames.length > 0 && line('Earlier usernames', ...earlier(usernames, ({ username }) => `@${username}`)),
    line('Invited by', !invited ? 'Not known. They joined before this server had IDs.' : invited.by ? fullName(invited.by) : 'The host’s own link'),
    others.length > 0 && line('Same link', `${others.slice(0, 5).join(' · ')}${others.length > 5 ? ` and ${others.length - 5} more` : ''}`),
  ].filter(Boolean))];
}

/**
 * The window with someone's profile. `rename(server)` asks for your name there, and `editProfile()` opens the window for changing your own. `place(id)` gives a server or
 * the private chats, `friendActions(friend)` what you can do with a friend, and `memberActions(server, member)` what brings
 * you to a private chat with someone from a server. `giveRoles(server, member)` opens the window for that. `voice()` is what voice.mjs knows about them.
 */
export function createPersonPanel({ place, rename, editProfile, friendActions, memberActions, giveRoles, describeEnd, isBlocked, voice }) {
  const panel = $('person-panel');
  const card = createCard();
  const buttons = el('div', 'card-actions');
  const pastPart = el('section', 'card-past');
  const volume = voice().makeVolume();
  $('person-body').append(card.node, volume.node, pastPart, buttons);
  let shown = null; // { server, member } as IDs
  let past = null; // for admins: what the server knows of the one who is shown
  let banned = null; // whether someone who has left is banned, for those who may ban people. Null: not known

  const since = (time, friend) => `${friend ? 'Friends' : 'Here'} since ${day(time)}`;

  /** Asks the server, once each time a profile opens. */
  async function findPast() {
    const [server, asked] = [place(shown.server), shown];
    if (!server?.numbers || asked.server === 'friends' || asked.member === server.you) return;
    const admin = isAdmin(server);
    if (!admin && (!may(server, 'ban') || find(server, asked.member))) return;
    const answer = await ask(...admin ? ['member/past', asked] : ['ban/list', { server: asked.server }]).catch(() => null); // then this part stays away
    if (shown !== asked || !answer) return;
    banned = admin ? answer.past.banned : answer.banned.some(({ id }) => id === asked.member);
    if (admin) {
      past = answer.past;
      pastPart.replaceChildren(...describePast(past));
    }
    render();
  }

  function render() {
    if (!shown || !panel.open) return;
    const server = place(shown.server);
    const friends = shown.server === 'friends';
    const member = server && find(server, shown.member);
    const left = server?.former.find(({ id }) => id === shown.member);
    if (!member && !left) return panel.close();
    const own = shown.member === server.you;
    card.paint({ ...member ?? left, server: friends && own ? 'me' : server.id, roles: friends ? [] : rolesOf(server, member ?? left),
      status: member?.ended ? describeEnd(member) : member ? [!friends && isBlocked(server.id, member.id) && 'Blocked', server.state === 'online' && (own && !member.online ? 'You look offline' : statusText(member)), member.joined && since(member.joined, friends)].filter(Boolean).join(' · ') : 'Not on this server any more' });
    setText($('person-title'), own ? 'Your profile' : `Profile of ${(member ?? left).name}`);
    pastPart.hidden = !past || !isAdmin(server);
    const heard = friends ? voice().callPlace() : server;
    volume.node.hidden = !member || member.ended || !voice().canTune(heard, member);
    if (!volume.node.hidden) volume.show(heard, member.id);
    const act = (action) => () => { panel.close(); action(); };
    // Rebuilt only when something changes, so a button keeps its focus.
    const entries = own ? [{ label: 'Edit profile', main: true, action: editProfile }, ...server.state === 'online' && !friends ? [{ label: 'Change name here', action: () => rename(place(server.id)) }, ...roleActions(server, member, giveRoles)] : []]
      : !member ? banned === false && may(server, 'ban') ? [{ icon: 'ban', label: 'Ban', danger: true, action: () => banDialog(place(server.id), left, { left: true }) }] : []
        : friends ? friendActions(member) : [...memberActions(server, member), ...roleActions(server, member, giveRoles), ...voice().personActions(server, member), ...powers(server, member)];
    const mark = `${server.id} ${shown.member} ${entries.map(({ label }) => label).join()}`;
    if (buttons.dataset.shows === mark) return;
    buttons.dataset.shows = mark;
    buttons.replaceChildren(...entries.map(({ label, icon: name, danger, main, action }) => {
      const node = button(`button ${danger ? 'button-danger' : main ? 'button-primary' : 'button-secondary'}`, '', act(action));
      node.append(...name ? [icon(name)] : [], label);
      return node;
    }));
  }

  $('person-close').addEventListener('click', () => panel.close());
  panel.addEventListener('mousedown', (event) => { if (event.target === panel) panel.close(); });
  panel.addEventListener('close', () => { if (!panel.open) shown = null; });
  const forget = () => {
    volume.forget();
    past = banned = null;
    pastPart.replaceChildren();
  };

  return {
    render,
    open(server, member) {
      shown = { server, member };
      forget();
      if (!panel.open) panel.showModal();
      render();
      // Otherwise the ID would look as if it were chosen, as the first thing that can be clicked.
      if (document.activeElement?.closest('.card-number')) $('person-close').focus({ focusVisible: false });
      void findPast();
    },
    close: () => panel.close(),
  };
}
