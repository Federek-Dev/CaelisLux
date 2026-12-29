/**
 * What deserves a notification in the corner, see notices.mjs for what's in one. A warning has to be true, last, and
 * tell what someone can do. Short breaks don't belong here: the app's local part only reports `trouble` once it lasts.
 * And every cause gets one warning, not one for everything that fails because of it. `page` is from main.mjs.
 */


const REST_MS = 60_000; // after the Internet is back, everything gets this long to connect before it counts as broken

const isOwner = (server) => server?.members.find(({ id }) => id === server.you)?.role === 'owner';
const quoted = (servers) => servers.map(({ name }) => `“${name}”`).join(', ').replace(/, ([^,]*)$/, ' and $1');
const again = (run) => ({ label: 'Try again', main: true, waiting: 'Trying…', run });
const friendsHere = (chats) => Boolean(chats?.members.some(({ id, online }) => online && id !== chats.you));
/** Whether this computer's own connection could be the reason: nothing else is connected either. */
const alone = ({ servers, chats }) => ![...servers.values()].some(({ state, hosted }) => state === 'online' && !hosted) && !friendsHere(chats());

// ---- Connections ----

function offlineWarning({ servers, chats, online, isListed }) {
  const wanted = [...servers.values()].filter(({ state, hosted }) => !['refused', 'waiting'].includes(state) && !hosted).filter(isListed);
  const away = wanted.filter(({ trouble }) => trouble === 'away');
  const tor = Boolean(chats()?.tor.trouble);
  const everything = wanted.length > 0 && away.length === wanted.length && tor && !friendsHere(chats());
  if (!everything && (online() || !(away.length || tor || chats()?.mailbox?.trouble === 'server'))) return null;
  return { id: 'offline', title: 'You seem to be offline', text: 'Nothing can be reached right now. Check your Internet connection. CaelisLux connects again by itself.', actions: [],
    solved: () => (online() ? 'Your connection is back.' : null) };
}

function torWarning({ chats, retryTor }) {
  const { tor } = chats() ?? {};
  if (!tor?.trouble) return null;
  const reason = tor.state === 'failed' ? tor.problem ?? 'Tor didn’t start.' : tor.state === 'ready' ? 'Tor works, but your friends can’t find this device yet.' : 'CaelisLux still can’t connect to Tor. Some networks block it.';
  return { id: 'tor', title: 'Private chats aren’t connected', text: `${reason} Your messages wait on this device until it works. Servers aren’t affected.`,
    actions: [{ ...again(async () => ((await retryTor()).ready ? '' : 'It still doesn’t work.')), waiting: 'Trying… This can take a minute or longer.' }],
    solved() { const now = chats()?.tor; return now?.state === 'ready' && !now.trouble ? 'Private chats are connected again.' : null; } };
}

/** Your mailbox doesn't work, so friends can't leave anything while you're offline. `trouble` is from lib/friends/mailboxes.mjs. */
function mailboxWarning(page) {
  const { chats, servers, retryMailbox, chooseMailbox, offerMailboxes } = page;
  const { mailbox, choosing, tor } = chats() ?? {};
  if (!mailbox?.trouble || choosing) return null;
  const { trouble, problem } = mailbox;
  // Without Tor, nobody can tell whether the server is fine.
  if (trouble === 'server' && (tor.state !== 'ready' || tor.trouble)) return null;
  const server = servers.get(mailbox.server);
  const name = `“${mailbox.name}”`;
  const other = { label: 'Choose another', run: chooseMailbox };
  const retry = { ...again(async () => ((await retryMailbox()).ready ? '' : 'It still doesn’t work.')), waiting: 'Trying… This can take half a minute.' };
  const until = (time) => `${time}, messages from friends wait on their devices.`;
  const notice = (title, text, ...actions) => ({ id: `mailbox-${trouble}`, title, text, actions,
    solved() { const now = chats()?.mailbox; return now?.server === mailbox.server && now.state === 'ready' && !now.trouble ? 'Your mailbox works again.' : null; } });
  if (trouble === 'full') return notice('New messages can’t be saved', `${problem} They stay in your mailbox until there is room.`, retry);
  if (trouble === 'inside') return notice('Your mailbox can’t be reached', `${name} can only be reached from inside its home network now. ${until('Until that changes')}`, other);
  if (trouble === 'off') {
    const mine = isOwner(server) && server.state === 'online' && !server.mailboxes;
    return notice('Your mailbox is switched off', `${name} doesn’t offer mailboxes any more. ${until('Until you have another one')}`,
      ...mine ? [{ label: 'Switch on again', main: true, run: () => offerMailboxes(server) }] : [], { ...other, main: !mine });
  }
  if (trouble === 'gone') return notice('Your mailbox is gone', `It isn’t on ${name} any more. No message is lost, because friends’ devices still have them. ${until('Until you have a new one')}`, { ...other, label: 'Choose a mailbox', main: true });
  if (server?.state === 'online') {
    return notice('Your mailbox can’t be reached', `You’re connected to ${name}, but its mailboxes can’t be reached over the Internet.${isOwner(server) ? ' Check the port in your router and the server’s address.' : ''} ${until('Until then')}`, retry, other);
  }
  return notice('Your mailbox can’t be reached', `${name} doesn’t answer. It may be switched off${alone(page) ? ', or your Internet connection may be down' : ''}. ${until('Until it’s back')}`, retry, other);
}

/** Servers that have been away for minutes. `told`: another warning already names this one. */
function awayWarning(page, told) {
  const { servers, retryServers, isListed } = page;
  const away = [...servers.values()].filter(({ id, trouble, hosted }) => trouble === 'away' && id !== told && !hosted).filter(isListed);
  if (!away.length) return null;
  const [one, more] = away;
  const about = away.map(({ id }) => id);
  const internet = alone(page) ? ', or your Internet connection may be down' : '';
  return { id: 'servers', about, title: more ? `${away.length} servers are offline` : `“${one.name}” is offline`,
    text: more ? `${quoted(away)} haven’t answered for a while. They may be switched off${internet}. CaelisLux keeps trying by itself.`
      : `It hasn’t answered for a while. It may be switched off${internet}.${isOwner(one) ? ' Check that it’s running.' : ''} CaelisLux keeps trying by itself.`,
    actions: [again(async () => ((await retryServers(about)).every(({ online }) => online) ? '' : more ? 'Not all of them are back.' : 'It still isn’t there.'))],
    solved() {
      const back = about.map((id) => servers.get(id)).filter((server) => server?.state === 'online');
      return back.length ? `${quoted(back)} ${back.length > 1 ? 'are' : 'is'} back.` : null;
    } };
}

/** What waiting doesn't solve. */
function serverWarnings({ servers, update, lookForUpdate }) {
  // If there's one already, its own card has the button.
  const newer = update?.() && !update().version ? [{ label: 'Look for the update', main: true, waiting: 'Looking…', run: async () => (await lookForUpdate() ? '' : 'There’s no newer version yet. Try again later.') }] : [];
  const words = {
    'app-too-old': (name) => ['Update CaelisLux', `${name} needs a newer version. Then you can connect again.`, newer],
    'app-too-new': (name) => [`${name} needs an update`, 'This server runs an older CaelisLux than you. Ask its host to update it.'],
    'wrong-server': (name) => [`${name} can’t be reached`, 'Something else answers at its address, and nothing was sent to it. Ask its host for a new invite link.'],
  };
  return [...servers.values()].filter(({ trouble }) => Object.hasOwn(words, trouble ?? '')).map(({ id, name, trouble }) => {
    const [title, text, actions = []] = words[trouble](`“${name}”`);
    return { id: `${trouble}-${id}`, title, text, actions, solved: () => (servers.get(id)?.state === 'online' ? `“${name}” is back.` : null) };
  });
}

/** People who want to join a server that you help to run. It isn't a warning, but someone waits for you. A muted server only shows a number. */
function applicantNotices({ servers, isMuted, applicants }) {
  return [...servers.values()].filter((server) => server.waiting > 0 && !isMuted(server)).map(({ id, name, waiting }) => ({ id: `waiting-${id}`, symbol: 'inbox',
    title: waiting === 1 ? 'Someone wants to join' : `${waiting} people want to join`, text: `${waiting === 1 ? 'They need' : 'Each needs'} your yes, or that of another admin, before they can see “${name}”.`,
    about: Array.from({ length: Math.min(waiting, 200) }, (_, index) => index), actions: [{ label: 'Show me', main: true, run() { applicants(servers.get(id)); } }] }));
}

// ---- Updates ----

/** A newer CaelisLux. It isn't a warning either. Whoever updates automatically only hears of it once it's ready. */
function updateNotice({ update, auto, hosting, installUpdate, openRelease }) {
  const { state, version, done } = update?.() ?? {};
  if (!version || (auto() && !['ready', 'starting'].includes(state))) return null;
  const ready = state === 'ready';
  const again = `CaelisLux closes and opens again by itself${hosting?.()?.state === 'running' ? ', and your server is offline for that moment' : ''}.`;
  return { id: 'update', about: [version, ready], symbol: 'download', title: `CaelisLux ${version} is ${ready ? 'ready' : 'here'}`,
    text: state === 'starting' ? 'CaelisLux closes in a moment and opens again by itself.' : state === 'loading' ? `Downloading… ${done} %. Then ${again}`
      : ready && auto() ? `It’s installed when you quit CaelisLux. If you restart now, ${again}` : ready ? again : `Updating takes about a minute. ${again}`,
    actions: state === 'starting' ? [] : [{ label: ready ? 'Restart now' : 'Update now', main: true, run: async () => { await installUpdate(); } }, { label: 'What’s new', run() { openRelease(version); } }] };
}

/** Messages to everyone from the people who make CaelisLux, one after the other. */
function newsNotices({ news }) {
  const [message] = news?.unread() ?? [];
  if (!message) return [];
  return [{ id: `news-${message.id}`, symbol: message.kind === 'warning' ? 'info' : message.kind === 'party' ? 'star' : 'bell', title: message.title, text: 'A message from the people who make CaelisLux.', actions: [{ label: 'Read it', main: true, run() { news.read(message); } }] }];
}

/** Your own servers on Linux, whose setup file you have to run yourself. The one on this PC comes with the app. */
function serverUpdateNotices({ servers, update, isNewer, openServerRelease }) {
  const newest = update?.()?.server;
  if (!newest) return [];
  return [...servers.values()].filter((server) => isOwner(server) && !server.hosted && server.state === 'online' && isNewer(newest, server.version)).map(({ id, name }) => ({ id: `update-${id}`, about: [newest], symbol: 'server',
    title: `An update for “${name}”`, text: `Version ${newest} of the server is out. Download its setup file and run it like the first time. All data stays.`, actions: [{ label: 'Show the download', main: true, run() { openServerRelease(newest); } }] }));
}

// ---- This computer ----

/** The server that runs on this PC. One that you've stopped yourself isn't a problem. */
function hostWarning({ hosting, servers, startServer, manageServer }) {
  const now = hosting?.();
  if (!now?.server || now.busy) return null;
  const name = `“${servers.get(now.server)?.name ?? 'Your server'}”`;
  const look = { label: 'Show me', main: true, run: manageServer };
  if (now.state === 'failed') {
    return { id: 'host', title: `${name} isn’t running`, text: `${now.problem} Nobody can reach your server now. CaelisLux keeps trying by itself.`, actions: [again(async () => { await startServer(); }), { ...look, main: false }],
      solved: () => (hosting()?.state === 'running' ? `${name} is running again.` : null) };
  }
  if (now.state !== 'running' || !now.open) return null;
  if (now.firewall !== 'fine') return { id: 'host-firewall', title: `Friends can’t reach ${name}`, text: 'Windows Firewall doesn’t let them through to your server any more.', actions: [look], solved: () => (hosting()?.firewall === 'fine' ? 'Windows Firewall lets friends through again.' : null) };
  if (now.nameProblem) return { id: 'host-name', title: `The name of ${name} doesn’t work`, text: `${now.nameProblem} When your home gets a new address, friends won’t find your server.`, actions: [look], solved: () => (hosting()?.nameProblem === null ? 'The name of your server works again.' : null) };
  return null;
}

function savingWarning({ unsaved, saveAccount }) {
  const problem = unsaved();
  return problem && { id: 'unsaved', title: 'Your changes can’t be saved', text: `${problem} New friends, servers and changes to your profile are lost if you close CaelisLux now.`,
    actions: [again(async () => { await saveAccount(); })], solved: () => 'Your changes are saved now.' };
}

function chatsWarning({ chats }) {
  const problem = chats()?.problem;
  return problem ? { id: 'chats', title: 'Your private chats can’t be opened', text: `${problem} Friends can’t reach you now. Your servers still work.`, actions: [] } : null;
}

function driveWarning({ chats, size, openSettings }) {
  const { space, mailbox } = chats() ?? {};
  if (!space?.low || mailbox?.trouble === 'full') return null;
  const full = space.free < space.spare;
  return { id: 'drive', title: 'Your drive is almost full', text: `Only ${size(space.free)} are free on the drive with your private chats. ${full ? `Until there are ${size(space.spare)} again, new pictures and files can’t be saved there.` : `Below ${size(space.spare)}, new pictures and files can’t be saved there any more.`}`,
    actions: [{ label: 'Space for chats', run: () => openSettings('friends') }], solved: () => (chats()?.space.low === false ? 'There’s enough room on your drive again.' : null) };
}

/** Gives a function that tells what counts right now, the most important first. */
export function createWarnings(page, now = Date.now) {
  let restUntil = 0;
  return () => {
    const offline = offlineWarning(page);
    if (offline) restUntil = now() + REST_MS;
    const mailbox = mailboxWarning(page);
    const covered = mailbox?.id === 'mailbox-server' ? page.chats().mailbox.server : null;
    const connections = offline ? [offline] : now() < restUntil ? [] : [torWarning(page), mailbox?.id === 'mailbox-server' ? mailbox : null, awayWarning(page, covered)];
    return [savingWarning(page), chatsWarning(page), hostWarning(page), ...serverWarnings(page), mailbox?.id === 'mailbox-server' ? null : mailbox, ...connections, driveWarning(page), ...applicantNotices(page), ...newsNotices(page), updateNotice(page), ...serverUpdateNotices(page)].filter(Boolean);
  };
}
