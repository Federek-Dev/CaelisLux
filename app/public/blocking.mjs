import { ask } from './api.mjs';
import { confirmDialog } from './dialogs.mjs';
import { button, complain, el, say, setText, sync } from './dom.mjs';
import { fullName } from './names.mjs';

/** Blocking people, and the list in the settings. `list()` is from the app's local part: [{ id, name, at, friend, places: [{ server, member }] }]. */
export function createBlocking({ list, servers }) {
  const find = (server, member) => list().find(({ places }) => places.some((place) => place.server === server && place.member === member));

  async function lift(entry) {
    try {
      await ask('unblock', { id: entry.id });
      say(`${entry.name} is no longer blocked.`);
    } catch (error) { complain(error); }
  }
  const unblock = (entry) => ({ icon: 'block', label: 'Unblock', action: () => lift(entry) });

  return {
    has: (server, member) => Boolean(find(server, member)),
    /** For the menu and the profile of someone on a server. `friend`: you're friends as well. */
    memberAction(server, member, friend) {
      const known = find(server.id, member.id);
      if (known) return unblock(known);
      return { icon: 'block', label: 'Block', danger: true, action: () => confirmDialog(`Block ${fullName(member)}?`,
        `You won’t see what they write on this server any more, and they can’t send you friend requests. ${friend ? 'You’re also friends. That ends too, but the chat stays for you to read. ' : ''}They aren’t told, and they still see what you write here.`, 'Block', async () => {
          await ask('block', { server: server.id, member: member.id });
          say(`${member.name} was blocked.`);
        }) };
    },
    /** The same for a friend, or someone who was one. */
    friendAction({ id, name, ended, blocked, places = [] }) {
      const known = blocked && list().find((entry) => entry.id === blocked);
      if (known) return unblock(known);
      const shared = places.map(({ server }) => servers.get(server)?.name).filter(Boolean);
      return { icon: 'block', label: 'Block', danger: true, action: () => confirmDialog(`Block ${name}?`,
        `${name} can’t reach you any more and can’t ask to be your friend.${shared.length ? ` You also won’t see what they write on ${shared.join(' and ')}.` : ''}${ended ? '' : ` Their app only says that you’re no longer friends.`} The chat stays for you to read.`, 'Block', async () => {
          await ask('block', { friend: id });
          say(`${name} was blocked.`);
        }) };
    },
    render(node, empty) {
      empty.hidden = list().length > 0;
      sync(node, [...list()].sort((a, b) => b.at - a.at), {
        key: ({ id }) => id,
        make: ({ id }) => el('li', 'manage-row', el('div', 'manage-copy', el('span', 'manage-name'), el('span', 'manage-detail')),
          el('div', 'manage-buttons', button('button button-secondary', 'Unblock', () => { const entry = list().find((one) => one.id === id); if (entry) void lift(entry); }))),
        update(row, { name, at, friend, places }) {
          setText(row.querySelector('.manage-name'), name);
          row.querySelector('button').ariaLabel = `Unblock ${name}`;
          const where = places.map(({ server }) => servers.get(server)?.name ?? 'a server you left');
          setText(row.querySelector('.manage-detail'), [friend && 'Private chats', ...new Set(where), `since ${new Date(at).toLocaleDateString([], { dateStyle: 'medium' })}`].filter(Boolean).join(' · '));
        },
      });
    },
  };
}
