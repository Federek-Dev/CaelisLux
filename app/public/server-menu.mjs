import { ask } from './api.mjs';
import { canDelete, deleteServerDialog, leaveDialog } from './dialogs.mjs';
import { complain } from './dom.mjs';
import { openMenu } from './menu.mjs';
import { MUTES, describeMute, isMuted, mute, unmute } from './muting.mjs';
import { may } from './rights.mjs';

/**
 * The menu that a right click on a server opens: first what is for everyone, then what the owner and admins often do, and some of it also with a role.
 * It's short on purpose. All of it and everything else is in the window behind the "…" next to the server's name, see "Server settings".
 *
 * `servers` are those in the list. The others do something with one of them: `settings(server, tab, focus)` opens that window, see
 * server-panel.mjs, then there are `invite`, `createChannel`, `createCategory`, `roles`, `refresh`, and `manage` for the one on this PC. `isStopped(server)` tells whether you've stopped that one.
 */
export function createServerMenu({ servers, settings, invite, createChannel, createCategory, roles, refresh, manage, isStopped }) {
  return (event, node, id) => {
    const server = servers.get(id);
    if (!server) return;
    // By the time of the click, the server may have changed or be gone.
    const act = (work) => async () => {
      const now = servers.get(id);
      try { if (now) await work(now); } catch (error) { complain(error); }
    };
    const role = server.members.find((member) => member.id === server.you)?.role;
    const online = server.state === 'online';
    const owner = online && role === 'owner';
    const admin = owner || (online && role === 'admin');
    const hosted = server.hosted && !server.deleted;
    openMenu(event, node, server.name, [
      online && server.channels.some(({ unread }) => unread > 0) && { icon: 'check', label: 'Mark as read', action: act(() => ask('server/read', { server: id })) },
      !server.deleted && (isMuted(server) ? { icon: 'bell', label: 'Unmute', note: server.muted === true ? '' : describeMute(server), action: act(unmute) }
        : { icon: 'bell-off', label: 'Mute', more: MUTES.map(([label, duration]) => ({ icon: 'bell-off', label, action: act((now) => mute(now, duration)) })) }),
      admin && server.waiting > 0 && { icon: 'inbox', label: 'People who want to join', note: String(server.waiting), action: act((now) => settings(now, 'joining')) },
      online && { icon: 'account', label: 'Change my name here', action: act((now) => settings(now, 'yours', 'name')) },
      !server.deleted && { icon: 'shield', label: 'Privacy', action: act((now) => settings(now, 'yours', 'privacy')) },
      !server.deleted && !server.declined && server.state !== 'waiting' && { icon: 'settings', label: 'Server settings', action: act((now) => settings(now)) },
      !online && !server.deleted && !isStopped(server) && server.state !== 'waiting' && !server.declined && { icon: 'refresh', label: 'Refresh', action: act(refresh) },
      (admin || hosted || server.manages || may(server, 'invite')) && { title: role === 'admin' ? 'For admins' : admin || hosted ? 'Your server'
        : [server.manages && 'Channels', may(server, 'invite') && 'People'].filter(Boolean).join(' and ').replace('and People', 'and people') },
      hosted && { icon: 'server', label: isStopped(server) ? 'Start it or change it' : 'Manage on this PC', action: act(() => manage()) },
      may(server, 'invite') && { icon: 'invite', label: 'Invite people', action: act(invite) },
      server.manages && { icon: 'plus', label: 'Create channel', action: act((now) => createChannel(now)) },
      server.manages && server.arranges && { icon: 'folder', label: 'Create category', action: act(createCategory) },
      admin && server.arranges && { icon: 'tag', label: 'Roles', action: act((now) => roles(now)) },
      'line',
      // The owner can't leave. Taking the server off the list is only of use while it doesn't answer.
      !hosted && !owner && { icon: 'kick', label: online ? 'Leave server' : server.state === 'waiting' ? 'Take back my request' : 'Remove from my list', danger: true, action: act(leaveDialog) },
      canDelete(server) && { icon: 'trash', label: 'Delete server', danger: true, action: act(deleteServerDialog) },
    ].filter(Boolean));
  };
}
