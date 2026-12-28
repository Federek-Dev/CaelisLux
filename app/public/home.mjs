import { ask } from './api.mjs';
import { describeFile } from './attachments.mjs';
import { describeCall } from './calls.mjs';
import { mailboxesDialog } from './dialogs.mjs';
import { $, badge, el, say, setText, sync, when } from './dom.mjs';
import { friendOf } from './friends.mjs';

/** The home page behind the logo: the chats you were in last, and all your friends. */

const RECENT = 12;

/** `friends` is from createFriendsPage() and `backup` from createBackupPage(), `chats()` gives the latest news about them. `servers` are those you're on. */
export function createHomePage({ app, chats, servers, friends, backup }) {
  let onlyOnline = false;

  for (const [id, online] of [['filter-all', false], ['filter-online', true]]) $(id).addEventListener('click', () => { onlyOnline = online; render(); });
  for (const id of ['home-add', 'home-add-first']) $(id).addEventListener('click', friends.add);

  // ---- The hint that there are mailboxes, or backups ----

  /** Only when it leads somewhere: a server offers mailboxes, or yours (`own`) could. Null: nothing to show. */
  function findMailboxHint({ mailbox, choosing }) {
    if (!app.mailboxHint || mailbox || choosing) return null;
    const all = [...servers.values()].filter((server) => !server.deleted && server.outside && server.state === 'online');
    if (all.some((server) => server.mailboxes)) return { own: null };
    const own = all.find((server) => server.members.find(({ id }) => id === server.you)?.role === 'owner');
    return own ? { own } : null;
  }
  /** One at a time: { icon, title, text, label, yes, name (of its switch), later }. */
  function findHint(current) {
    const mailbox = current.friends.length ? findMailboxHint(current) : null;
    if (mailbox) {
      const { own } = mailbox;
      return { icon: 'inbox', title: 'Get messages while you’re offline', label: own ? 'Switch on mailboxes' : 'Choose a mailbox', yes: () => (own ? mailboxesDialog(own) : friends.chooseMailbox()),
        text: own ? `Your server “${own.name}” can keep encrypted messages for you and your friends until you’re back. Nobody there can read them.`
          : 'Choose a mailbox on a server. Friends leave encrypted messages there, and you get them when you’re back.',
        name: 'mailboxHint', later: 'You can choose a mailbox later in the settings, under Private chats.' };
    }
    const wanted = backup.hint();
    return wanted && { icon: 'shield', ...wanted, label: 'Make a backup', yes: backup.make, name: 'backupHint', later: 'You can make a backup at any time in the settings, under Account.' };
  }
  let hint = null;
  function renderHint(now) {
    hint = now;
    $('home-hint').hidden = !hint;
    if (!hint) return;
    $('home-hint-icon').setAttribute('href', `#i-${hint.icon}`);
    setText($('home-hint-title'), hint.title);
    setText($('home-hint-text'), hint.text);
    setText($('home-hint-yes'), hint.label);
  }
  $('home-hint-yes').addEventListener('click', () => hint?.yes());
  $('home-hint-no').addEventListener('click', async () => {
    if (!hint) return; // a second click while it's on its way out
    const { name, later } = hint;
    app[name] = false;
    render();
    say(later);
    try { await ask('settings', { [name]: false }); } catch (error) { say(error.message); }
  });

  function describe({ from, text, file, files, call }, you, name) {
    if (call) {
      const { title, detail } = describeCall(call, from === you, name);
      return [title, detail].filter(Boolean).join(' · ');
    }
    const what = text || (files > 1 ? `${files} files` : describeFile(file));
    return from === you ? `You: ${what}` : what;
  }

  function renderRecent(channels, people) {
    const list = channels.filter(({ id, newest }) => newest && people.has(id)).sort((a, b) => b.last - a.last).slice(0, RECENT);
    sync($('recent-list'), list, {
      key: ({ id }) => id,
      make({ id }) {
        const line = friends.makeLine(id);
        line.append(el('span', 'home-side', el('time', 'home-time')));
        return el('li', '', line);
      },
      update(item, { id, unread, newest }) {
        const line = item.firstChild;
        const friend = people.get(id);
        friends.fillLine(line, friend, { unread, ...!friend.ended && { status: friends.isTyping(id) ? 'Typing…' : describe(newest, chats().you, friend.name) } });
        const side = line.lastChild;
        setText(side.firstChild, when(newest.at));
        side.firstChild.dateTime = new Date(newest.at).toISOString();
        badge(side, unread);
      },
    });
    const empty = $('recent-empty');
    empty.hidden = list.length > 0;
    setText(empty, channels.some(({ newest }) => newest) ? 'Nobody you wrote with is online right now.' : 'No chats yet. Click a friend to write to them.');
  }

  function renderFriends(people) {
    const list = [...people.values()].filter(({ ended }) => !ended).sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
    sync($('home-friends'), list, {
      key: ({ id }) => id,
      make: ({ id }) => el('li', '', friends.makeLine(id)),
      update(item, friend) { friends.fillLine(item.firstChild, friend); },
    });
    $('home-friends-empty').hidden = list.length > 0;
    setText($('home-friends-empty'), chats().friends.length ? 'None of your friends are online right now.' : 'No friends here yet.');
  }

  function render() {
    const current = chats();
    const all = (current?.friends ?? []).map(({ id }) => friendOf(current, id));
    const past = (current?.members ?? []).filter(({ ended }) => ended);
    const known = all.length + past.length > 0;
    const online = all.filter((friend) => friend.online);
    const usable = Boolean(current) && !current.problem;
    const note = !current ? null : current.problem ?? (all.length ? friends.note() : null);
    setText($('home-note'), note ?? '');
    $('home-note').hidden = !note;
    // While you look offline, you can't see who is online. The note says so.
    const filtered = all.length > 0 && app.status !== 'hidden';
    $('home-filter').hidden = !filtered || !usable;
    $('recent-card').hidden = $('home-friends-card').hidden = !known || !usable;
    $('home-first').hidden = known || !usable;
    renderHint(usable && (all.length || servers.size) ? findHint(current) : null);
    if (!known || !usable) return;
    setText($('filter-online'), `Online · ${online.length}`);
    for (const [id, active] of [['filter-all', !onlyOnline], ['filter-online', onlyOnline]]) {
      $(id).classList.toggle('active', active);
      $(id).setAttribute('aria-checked', String(active));
    }
    const people = new Map((onlyOnline && filtered ? online : [...all, ...past]).map((friend) => [friend.id, friend]));
    renderRecent(current.channels, people);
    renderFriends(people);
  }

  return { render };
}
