import { ask } from './api.mjs';
import { createRinging } from './calls.mjs';
import { askDialog } from './dialogs.mjs';
import { $, button, complain, el, icon, say, setText, sync } from './dom.mjs';
import { friendOf } from './friends.mjs';
import { paintDesign } from './people.mjs';
import { paintFace } from './pictures.mjs';
import { may, outranks } from './rights.mjs';
import { TALK, partsOf } from './shared/shortcuts.mjs';
import { createScreens } from './screens.mjs';
import { createSound } from './sound.mjs';
import { play, prepareVoice } from './sounds.mjs';
import { createVoiceDetails, qualityOf } from './voice-details.mjs';
import { createVolume, volumeOf } from './volume.mjs';
import { createVoiceRoom } from './voice-room.mjs';

/**
 * Voice channels on the page: going in and out, the bar above your profile, and who is there. The sound itself is in sound.mjs, and screens are in screens.mjs.
 * A call with a friend is almost the same, see callPlace().
 */

const FRIENDS = 'friends'; // in the place of a server, for calls
const GAPS = 2 * 60_000; // ms in which gaps count
const find = (list, id) => list.find((one) => one.id === id) ?? null;
/** The symbols beside someone in a voice channel: [icon, class, text]. */
function marksOf({ muted, deaf, silenced, sharing }) {
  if (silenced) return [['mic-off', 'silenced', 'Muted for everyone'], ...deaf ? [['ear-off', '', 'Deafened']] : []];
  return [...sharing ? [['screen', 'live', 'Is sharing a screen']] : [], ...muted ? [['mic-off', '', 'Muted']] : [], ...deaf ? [['ear-off', '', 'Deafened']] : []];
}

/**
 * `show(server, channel)` opens a channel, and `openPerson(server, member)` a profile. `personMenu(event, node, server, member)`
 * is their right-click menu. `chats()` gives the private chats, and `onNoServer(friend)` explains why a call didn't work. `openSetting(id)` leads to a switch in the settings. `onChange()` draws what else shows the channel you're in.
 */
export function createVoicePage({ app, servers, chats, onNoServer, isBlocked, show, openPerson, personMenu, openSetting, onChange }) {
  let talk = null; // { server, channel, state, delay, muted, deaf }, as the local part says it. In a call, the server is "friends"
  let call = null; // a call with a friend, from the first ring to the end: { friend, caller, state, quiet, since }, see app/lib/calls.mjs
  let coming = null; // { server, channel } that you've just clicked, until you're in it or not
  let toWatch = null; // { server, channel, member }: a screen you've clicked before you were in the channel
  let problem = null; // why your microphone doesn't work
  let onLevel = null;
  let gaps = []; // when something of what someone said came too late
  const wish = { muted: false, deaf: false }; // what you've chosen. It stays when you leave
  const speaking = new Set(); // members who can be heard now, in your channel. You're among them

  const sound = createSound({
    onSpeaking(member, on) {
      const { you } = serverOf(talk?.server) ?? {};
      if (on) speaking.add(member ?? you);
      else speaking.delete(member ?? you);
      paintSpeaking();
    },
    // Whoever goes from one channel to another loses the line to the first one.
    onLost() { if (talk && coming === null) void ask('voice/leave').catch(() => {}); },
    onMicrophone(news) {
      if (news && news !== problem) complain(news);
      problem = news;
      apply();
      renderBar();
    },
    onLevel: (news) => onLevel?.(news),
    onGap() {
      gaps.push(performance.now());
      renderBar();
    },
  });

  const screens = createScreens({
    talk: () => talk, sound, onChange, settings: () => app.voice.screen,
    nameOf: (member, id = talk?.server) => find(serverOf(id)?.members ?? [], member)?.name ?? 'Someone',
    back: () => { if (talk) show(talk.server, talk.channel); },
    volumes: {
      of: (member, id = talk?.server) => serverOf(id)?.screenVolumes[member] ?? 100,
      /** Counts from now on. What it gives saves it, a moment after the last movement of the slider. */
      set(member, volume, id = talk?.server) {
        const place = id === FRIENDS ? chats() : servers.get(id);
        if (!place) return () => {};
        place.screenVolumes = { ...place.screenVolumes, [member]: volume };
        return () => ask('voice/volume', { server: id, member, volume, screen: true }).catch(complain);
      },
    },
  });

  // ---- A call with a friend ----

  const isCall = (one) => one?.server === FRIENDS;
  /** You've called someone who hasn't answered yet, or have just agreed to talk. */
  const isWaiting = () => Boolean(call) && !isCall(talk) && (call.caller || !['calling', 'ringing'].includes(call.state));
  /** The friend you're talking to or calling, or null. */
  const partner = () => (isCall(talk) ? talk.channel : isWaiting() ? call.friend : null);
  /**
   * The private chats as if they were a server, with the call as a voice channel. So everything here can show it. The friend has a
   * card from the start, and `waiting` says that they aren't there yet.
   */
  function callPlace() {
    const all = chats();
    if (!all) return undefined;
    const members = all.members.map((member) => (member.id === all.you ? { ...member, server: 'me' } : member));
    const id = partner();
    const there = isCall(talk) ? talk.people : [];
    const { muted, deaf } = wish;
    const seatOf = (member) => there.find((one) => one.member === member);
    const people = [seatOf(all.you) ?? { member: all.you, muted: muted || deaf, deaf }, seatOf(id) ?? { member: id, waiting: true }];
    return { ...all, id: FRIENDS, name: 'Private call', state: 'online', voice: true, screens: true, members,
      channels: id === null ? [] : [{ id, name: find(members, id)?.name ?? 'Your friend', voice: true, speaks: true, shares: talk?.state === 'on', people }] };
  }
  const serverOf = (id) => (id === FRIENDS ? callPlace() : servers.get(id));
  /** What the page of a chat shows during a call with this friend: { server, channel, since, note, end }, or null. */
  function callWith(friend) {
    if (friend === null || partner() !== friend) return null;
    const server = callPlace();
    const [channel] = server.channels;
    const alone = channel.people.some(({ waiting }) => waiting);
    const note = isWaiting() ? { calling: 'Calling…', ringing: 'Ringing…' }[call.state] ?? 'Connecting…' : talk.state !== 'on' || !call?.since ? 'Connecting…' : alone ? `Waiting for ${channel.name} to come back…` : null;
    return { server, channel, since: note ? null : call.since, note, end: isWaiting() && call.caller ? 'Cancel' : 'Hang up' };
  }
  const ringing = createRinging({ friendOf: (id) => friendOf(chats(), id), accept: () => { void answer(); }, decline: () => { ask('call/end').catch(complain); }, isTalking: () => Boolean(talk) });
  /** Calls a friend, always after a click. */
  async function start(friend) {
    prepareVoice();
    try { await ask('call/start', { friend }); } catch (error) {
      if (error.code === 'no-server') onNoServer(friend);
      else complain(error);
    }
  }
  async function answer() {
    if (!call) return;
    const { friend } = call;
    prepareVoice();
    try { await ask('call/accept'); } catch (error) { return complain(error); }
    return show(FRIENDS, friend);
  }

  // ---- What you are in ----

  const here = () => {
    const server = serverOf(talk?.server);
    return { server, channel: server ? find(server.channels, talk.channel) : null };
  };
  const silenced = () => { const { server } = here(); return Boolean(server && find(server.members, server.you)?.silenced); };
  /** What counts now: who can't hear anyone doesn't talk either, and where you may not talk, nothing is sent. */
  function stateNow(channel = here().channel) {
    return { muted: wish.muted || wish.deaf || Boolean(problem) || channel?.speaks === false || silenced(), deaf: wish.deaf };
  }
  function apply() {
    if (!talk) return;
    const state = stateNow();
    if (state.muted === talk.muted && state.deaf === talk.deaf) return;
    Object.assign(talk, state);
    sound.set(state);
    ask('voice/state', state).catch(() => {}); // then the connection is gone anyway
  }

  /** `join(state)` gets the line from the local part. */
  async function enter(server, channel, join = (state) => ask('voice/join', { server: server.id, channel: channel.id, ...state })) {
    const mine = coming = { server: server.id, channel: channel.id };
    problem = null;
    onChange();
    const isNewest = () => coming === mine; // no other channel was clicked since
    try {
      const { line } = await join(stateNow(channel));
      const { channels } = serverOf(server.id) ?? server;
      // You may have muted yourself in the meantime.
      if (line && isNewest()) await sound.connect(line, stateNow(find(channels, channel.id) ?? channel), gainsOn(server.id), server.id === FRIENDS);
      else if (isNewest()) await ask('voice/leave'); // the local part has something else in mind. Better nowhere than there without sound
    } catch (error) {
      complain(error);
      if (talk && isNewest()) void ask('voice/leave').catch(() => {});
    } finally {
      if (isNewest()) coming = null;
      apply();
      onChange();
    }
  }
  /** Goes into a voice channel, always after a click. */
  function join(serverId, channelId) {
    const server = servers.get(serverId);
    const channel = server && find(server.channels, channelId);
    if (!channel?.voice || server.state !== 'online' || isThere(coming ?? talk, serverId, channelId)) return;
    if (app.status !== 'hidden') return void enter(server, channel);
    askDialog('You look offline', `In a voice channel, everyone on “${server.name}” who can see it also sees you there.`, 'Join anyway', async () => { void enter(server, channel); });
  }
  const isThere = (one, serverId, channelId) => one?.server === serverId && one.channel === channelId;
  const isIn = (serverId, channelId) => isThere(talk, serverId, channelId);
  const leave = () => ask(isWaiting() ? 'call/end' : 'voice/leave').catch(complain);

  function toggleMuted() {
    if (silenced()) return say('You were muted for everyone on this server.');
    if (here().channel?.speaks === false) return say('You can only listen in this channel.');
    const { muted, deaf } = stateNow();
    wish.muted = !muted;
    if (muted) wish.deaf = false; // whoever wants to talk wants to hear as well
    problem = null; // it may work this time
    apply();
    void play(!muted ? 'muted' : deaf ? 'undeafened' : 'unmuted');
    return renderBar();
  }
  function toggleDeaf() {
    wish.deaf = !wish.deaf;
    apply();
    void play(wish.deaf ? 'deafened' : 'undeafened');
    renderBar();
  }

  /** Shows someone's screen, and goes into the channel for it. */
  function watch(serverId, channelId, member) {
    if (isIn(serverId, channelId) && talk.state === 'on') return void screens.watch(member);
    toWatch = { server: serverId, channel: channelId, member };
    return join(serverId, channelId);
  }
  /** The same from the symbol beside someone's name, which can be clicked from everywhere. So it also shows the page where the picture is large. */
  function openScreen(serverId, channelId, member) {
    show(serverId, channelId);
    if (member === serverOf(serverId)?.you) screens.watchOwn(member);
    else watch(serverId, channelId, member);
  }
  const screenMenu = (event, node, serverId, member) => screens.menu(event, node, member, { place: serverId, own: member === serverOf(serverId)?.you });
  function toggleShare() {
    if (screens.sharing) return screens.stop();
    if (silenced()) return say('You were muted for everyone on this server.');
    if (talk?.state !== 'on') return say('Wait until you’re connected.');
    if (!here().channel?.shares) return say('You can’t share your screen in this channel.');
    return screens.choose();
  }

  /** What a shortcut does. False: nothing. */
  function use(action) {
    if (!talk && !isWaiting()) return false;
    if (action === 'mute') toggleMuted();
    else if (action === 'deafen') toggleDeaf();
    else if (action === 'leave') void leave();
    else if (action === 'share') {
      if (!screens.sharing && document.querySelector('dialog[open]')) return say('Close this window first, then you can share your screen.');
      toggleShare();
    }
    return true;
  }

  /** With a key for push to talk, only what you say while you hold it is sent. */
  function keysChanged() { sound.change({ hold: Boolean(app.shortcuts[TALK]) }); }

  // ---- The bar above your profile ----

  const bar = $('voice-bar');
  const details = createVoiceDetails({ state: () => talk && { on: talk.state === 'on', name: nameNow(), delay: talk.delay, gaps: countGaps(), through: isCall(talk) ? servers.get(talk.through)?.name ?? 'A server' : null } });
  const state = button('voice-state', '');
  const stateText = el('span', 'voice-state-text');
  state.append(icon('signal'), stateText);
  state.popoverTargetElement = details.card;
  const where = button('voice-where', '', () => { if (isWaiting()) show(FRIENDS, call.friend); else if (talk) show(talk.server, talk.channel); });
  const place = el('div', 'voice-place', state, where);
  function countGaps() {
    const now = performance.now();
    gaps = gaps.filter((at) => now - at < GAPS);
    return gaps.length;
  }
  function nameNow() {
    const { server, channel } = isWaiting() ? { server: callPlace(), channel: callPlace().channels[0] } : here();
    return `${channel?.name ?? '…'} · ${server?.name ?? '…'}`;
  }
  const tool = (act) => button('icon-button voice-tool', '', act);
  const [mic, ears, music, screen, end] = [tool(toggleMuted), tool(toggleDeaf), tool(() => screens.toggleMusic()), tool(toggleShare), tool(leave)];
  music.classList.add('voice-music');
  end.append(icon('hang-up'));
  end.classList.add('voice-end');
  bar.append(place, el('div', 'voice-tools', mic, ears, music, screen, end));

  /** `action` is what a shortcut would do. Its keys are shown too. */
  function paintTool(node, off, symbols, label, action) {
    const symbol = symbols[off ? 1 : 0];
    if (node.dataset.symbol !== symbol) {
      node.dataset.symbol = symbol;
      node.replaceChildren(icon(symbol));
    }
    node.classList.toggle('off', off);
    node.setAttribute('aria-pressed', String(off));
    node.ariaLabel = label;
    node.title = withKeys(label, action);
  }
  const withKeys = (label, action) => (app.shortcuts[action] ? `${label} (${partsOf(app.shortcuts[action]).join(' + ')})` : label);
  function renderBar() {
    const { server, channel } = here();
    // Calling someone leaves a voice channel at once, but its end may only be known a moment later. The bar shows the call all the same.
    const waits = isWaiting();
    bar.hidden = !talk && !waits;
    bar.ariaLabel = waits || isCall(talk) ? 'Private call' : 'Voice channel';
    document.body.dataset.talk = bar.hidden ? 'off' : 'on';
    details.render();
    if (bar.hidden) return;
    const on = !waits && talk.state === 'on';
    state.popoverTargetElement = waits ? null : details.card;
    bar.dataset.state = on ? 'on' : 'connecting';
    const now = stateNow();
    const key = !now.muted && app.shortcuts[TALK];
    setText(stateText, waits && call.state === 'ringing' ? 'Ringing…' : waits && call.state === 'calling' ? 'Calling…' : !on ? 'Connecting…' : screens.sharing ? 'Sharing screen' : key ? `Hold ${partsOf(key).join(' + ')} to talk` : isCall(talk) ? 'In a call' : 'In voice');
    setText(where, nameNow());
    state.dataset.quality = on ? qualityOf(talk.delay, countGaps()) : 'none';
    state.title = [`${stateText.textContent}${on && talk.delay !== null ? `, ping ${talk.delay} ms` : ''}`, ...waits ? [] : ['Click for more about the connection']].join('. ');
    state.ariaLabel = `${stateText.textContent}${waits ? '' : '. Details of the connection'}`;
    where.title = `Open ${where.textContent}`;
    paintTool(mic, now.muted, ['mic', 'mic-off'], silenced() ? 'Muted for everyone' : channel?.speaks === false ? 'You can only listen here' : problem ? 'Your microphone doesn’t work. Try again' : now.muted ? 'Unmute' : 'Mute', 'mute');
    paintTool(ears, now.deaf, ['ear', 'ear-off'], now.deaf ? 'Undeafen' : 'Deafen', 'deafen');
    screen.hidden = waits || !server?.screens;
    screens.paintMusic(music);
    end.ariaLabel = waits && call.caller ? 'Cancel the call' : waits || isCall(talk) ? 'Hang up' : 'Leave the voice channel';
    paintTool(screen, screens.sharing, ['screen', 'screen-off'], screens.sharing ? 'Stop sharing your screen' : channel?.shares ? 'Share your screen' : 'You can’t share your screen here', 'share');
    end.title = withKeys(end.ariaLabel, 'leave');
    screen.classList.toggle('faint', !channel?.shares && !screens.sharing);
  }
  /** The names of those who watch someone's screen. */
  const viewersOf = (server, channel, member) => (channel?.people ?? []).filter(({ watching }) => watching === member).map((person) => find(server.members, person.member)?.name ?? 'Someone');
  /** The picture of a screen is on the page of the voice channel, or in a corner while you look at something else. */
  function placeScreen() {
    const { server, channel } = here();
    const room = $('voice-room');
    screens.again(channel?.people ?? []);
    screens.render(room.checkVisibility() && room.dataset.place === `${talk?.server}/${talk?.channel}`, screens.watched === null ? [] : viewersOf(server, channel, screens.watched));
  }

  // ---- Who is there ----

  function paintSpeaking() {
    for (const node of document.querySelectorAll('[data-voice]')) {
      const [server, channel, member] = node.dataset.voice.split('/');
      node.classList.toggle('speaking', talk?.server === server && talk.channel === Number(channel) && speaking.has(Number(member)));
    }
  }
  /** The people of a voice channel, below it in the list and as cards on its page. */
  function renderPeople(list, server, channel) {
    const inside = isIn(server.id, channel.id);
    const shared = list.id !== 'voice-cards' ? [] : channel.people.filter(({ member, sharing }) => sharing && !isBlocked(server.id, member) && !(inside && screens.watched === member));
    sync(list, [...shared.map((person) => ({ ...person, screen: true })), ...channel.people], {
      key: ({ member, screen: isScreen }) => (isScreen ? `screen ${member}` : member),
      make({ member, screen: isScreen }) {
        if (isScreen) return makeScreen(server.id, channel.id, member, member === server.you);
        const node = button('voice-person', '', () => openPerson(server.id, member));
        node.dataset.voice = `${server.id}/${channel.id}/${member}`;
        node.append(el('span', 'contact-avatar'), el('span', 'voice-name'), el('span', 'voice-marks'));
        node.addEventListener('contextmenu', (event) => {
          event.stopPropagation(); // the channel has a menu of its own
          personMenu(event, node, server.id, member);
        });
        // The symbol of a shared screen is a button of its own, and buttons can't be in one another.
        const live = button('voice-live', '', () => openScreen(server.id, channel.id, member));
        live.append(icon('screen'));
        live.addEventListener('contextmenu', (event) => screenMenu(event, live, server.id, member));
        return el('li', '', node, live);
      },
      update(item, person) {
        if (person.screen) return paintScreen(item.firstChild, server, channel, person.member);
        const [node, live] = item.children;
        const [face, name, marks] = node.children;
        const card = list.id === 'voice-cards';
        const member = find(server.members, person.member) ?? { id: person.member, name: 'Someone' };
        paintFace(face, { server: server.id, ...member });
        node.classList.toggle('voice-card', card);
        node.classList.toggle('waiting', Boolean(person.waiting));
        if (card) paintDesign(node, member);
        setText(name, member.name);
        const [shown, blocked] = [marksOf(person), isBlocked(server.id, person.member)];
        if (blocked) shown.push(['block', '', 'Blocked, so you don’t hear them']);
        const opens = !blocked && shown.some(([symbol]) => symbol === 'screen');
        live.hidden = !opens;
        if (opens) live.ariaLabel = live.title = member.id === server.you ? 'Show your screen large' : `${inside ? 'Watch' : 'Join and watch'} ${member.name}’s screen`;
        const drawn = shown.filter(([symbol]) => !opens || symbol !== 'screen');
        const key = drawn.map(([symbol, kind]) => symbol + kind).join();
        if (marks.dataset.shows !== key) {
          marks.dataset.shows = key;
          marks.replaceChildren(...drawn.map(([symbol, kind, text]) => Object.assign(el('span', `voice-mark ${kind}`, icon(symbol)), { title: text })));
        }
        node.classList.toggle('blocked', blocked);
        node.ariaLabel = [member.name + (person.member === server.you ? ' (you)' : ''), ...shown.map(([, , text]) => text)].join(', ');
        node.title = member.id === server.you ? `${member.name} (you)` : member.name;
        return undefined;
      },
    });
    paintSpeaking();
  }
  /** A card for a shared screen, before those of the people. Yours has a small picture of what the others see. A click makes it large. */
  function makeScreen(serverId, channelId, member, yours) {
    const copy = [el('span', 'voice-name'), el('span', 'screen-text')];
    if (!yours) {
      const node = button('voice-card screen-card', '', () => watch(serverId, channelId, member));
      node.addEventListener('contextmenu', (event) => screenMenu(event, node, serverId, member));
      return el('li', '', node);
    }
    // The whole picture can be clicked. The button says so, and is there for the keyboard.
    const [preview, large] = [el('div', 'screen-preview'), button('screen-large', '', () => screens.watchOwn(member))];
    preview.addEventListener('click', () => screens.watchOwn(member));
    large.append(icon('expand'));
    large.ariaLabel = 'Show your screen large';
    const card = el('div', 'voice-card screen-card yours', preview, el('div', 'screen-copy', ...copy), large, button('button button-secondary', 'Stop', screens.stop));
    card.addEventListener('contextmenu', (event) => screenMenu(event, card, serverId, member));
    return el('li', '', card);
  }
  function paintScreen(node, server, channel, member) {
    if (member !== server.you) {
      if (!node.childElementCount) node.append(icon('screen'), el('span', 'voice-name'), el('span', 'screen-text'), Object.assign(el('span', 'voice-marks', icon('voice-off')), { title: 'Muted' }));
      const silent = screens.isSilent(member, server.id);
      node.querySelector('.voice-marks').hidden = !silent;
      const [name, act] = [`${find(server.members, member)?.name ?? 'Someone'}’s screen`, isIn(server.id, channel.id) ? 'Watch' : 'Join and watch'];
      setText(node.querySelector('.voice-name'), name);
      setText(node.querySelector('.screen-text'), act);
      node.ariaLabel = `${name}, ${act.toLowerCase()}${silent ? ', muted' : ''}`;
      return;
    }
    const viewers = viewersOf(server, channel, member);
    const preview = node.querySelector('.screen-preview');
    if (screens.preview && screens.preview.parentElement !== preview) {
      preview.replaceChildren(screens.preview);
      void screens.preview.play().catch(() => {}); // it stops when it's moved
    }
    setText(node.querySelector('.voice-name'), 'Your screen');
    setText(node.querySelector('.screen-text'), !viewers.length ? 'Nobody is watching yet' : viewers.length < 3 ? `${viewers.join(' and ')} ${viewers.length === 1 ? 'is' : 'are'} watching` : `${viewers.length} people are watching`);
    node.title = `${viewers.length ? `Watching: ${viewers.join(', ')}` : 'Nobody is watching yet'}. Click to see it large`;
  }

  const renderRoom = createVoiceRoom({ renderPeople, isIn, isComing: (serverId, channelId) => isThere(coming, serverId, channelId), join, leave, placeScreen, share: { can: (server, channel) => server.screens && channel.shares && !silenced() && !screens.sharing, begin: toggleShare } });

  /** What you can do with someone because of their voice, for menus and profiles. */
  function personActions(server, member) {
    if (!server.voice || server.state !== 'online' || !may(server, 'mute') || !outranks(server, member)) return [];
    const there = server.channels.flatMap(({ people = [] }) => people).find((one) => one.member === member.id);
    const inVoice = Boolean(there);
    const target = { server: server.id, member: member.id };
    return [
      ...inVoice || member.silenced ? [{ icon: member.silenced ? 'mic' : 'mic-off', label: member.silenced ? 'Let them talk again' : 'Mute for everyone', action: () => ask('voice/mute', { ...target, on: !member.silenced }).catch(complain) }] : [],
      ...there?.sharing ? [{ icon: 'screen-off', label: 'Stop their screen', action: () => ask('screen/end', target).catch(complain) }] : [],
      ...inVoice ? [{ icon: 'hang-up', label: 'Disconnect from voice', action: () => ask('voice/disconnect', target).catch(complain) }] : [],
    ];
  }
  /** Whether it makes sense to choose how loud someone is. */
  const canTune = (server, member) => Boolean(server.voice) && member.id !== server.you && (server.volumes[member.id] !== undefined || server.channels.some(({ people = [] }) => people.some((one) => one.member === member.id)));
  /** By how much everyone is louder or quieter for you. */
  function gainsOn(id) {
    const server = id === FRIENDS ? chats() : servers.get(id);
    return Object.fromEntries(Object.keys(server?.volumes ?? {}).map((member) => [member, volumeOf(server, member, app.voice.louder) / 100]));
  }
  const hearAsWished = () => { if (talk) sound.setGains(gainsOn(talk.server)); };
  /** A slider for how loud you hear someone, see volume.mjs. */
  const makeVolume = () => createVolume({ isLouder: () => app.voice.louder, openSetting: () => openSetting('voice-louder'), hear({ id }, member, volume) {
    const server = id === FRIENDS ? chats() : servers.get(id);
    if (!server) return;
    server.volumes = { ...server.volumes, [member]: volume };
    hearAsWished();
  } });

  /** Someone else has come or gone, or begins or stops to show a screen. That's heard once you're there yourself. */
  function hearOthers(you, people, earlier) {
    const [now, old] = [people, earlier].map((list) => list.map(({ member }) => member));
    for (const member of speaking) if (!now.includes(member)) speaking.delete(member);
    if (now.length) sound.setPeople(now);
    if (talk.state !== 'on' || !old.includes(you) || !now.includes(you)) return;
    // Yours has been heard already.
    const others = (sharing) => people.some((one) => one.member !== you && Boolean(one.sharing) === sharing && earlier.some((was) => was.member === one.member && Boolean(was.sharing) !== sharing));
    if (now.some((member) => !old.includes(member))) void play('join');
    else if (old.some((member) => !now.includes(member))) void play('left');
    else if (others(true)) void play('shared');
    else if (others(false)) void play('unshared');
  }

  return {
    join, leave, use, keysChanged, isIn, start, callWith, callPlace,
    /** Whether you're in a call, or about to be. */
    get calling() { return partner() !== null; },
    /** Whether you're watching someone's screen. */
    get watching() { return screens.watched !== null; },
    hold: (on) => sound.hold(on), renderPeople, renderRoom, personActions, canTune, makeVolume,
    /** The server you're talking on, for its mark in the server bar. */
    get server() { return talk?.server ?? (isWaiting() ? FRIENDS : null); },
    /** For the settings: the test of the microphone. */
    test: (on) => sound.test(on),
    /** Also for the settings: `hear` gets how loud you are, in a test and while you talk, until it's null. */
    watch(hear) {
      onLevel = hear;
      sound.watch(Boolean(hear));
    },
    change(settings) {
      sound.change(settings);
      if ('louder' in settings) hearAsWished();
    },
    /** The page starts, or starts again. */
    load(news, settings, ring) {
      sound.change(settings);
      keysChanged();
      call = ring;
      ringing.show(call);
      this.changed({ talk: news, reason: null });
    },
    /** News about a call. `end` says how it ended. */
    callChanged({ call: news, end: how }) {
      const before = call;
      call = news;
      if (news?.state === 'agreed' && before?.state !== 'agreed') {
        const server = callPlace();
        void enter(server, server.channels[0], (state) => ask('call/enter', state));
      } else if (news?.state === 'on' && before?.state !== 'on') void play('join');
      ringing.show(call);
      if (!news && before) {
        if (isCall(coming)) coming = null;
        if (before.state === 'on') void play(how.by === 'friend' ? 'left' : 'leave');
        if (how.code === 'no-server') onNoServer(before.friend);
        else if (how.reason) (['calling', 'ringing'].includes(before.state) ? say : complain)(how.reason);
      }
      onChange();
    },
    /** News about the channel you're in. */
    changed({ talk: news, reason }) {
      const before = talk;
      talk = news && before && news.server === before.server && news.channel === before.channel ? { ...news, muted: before.muted, deaf: before.deaf } : news;
      if (!news || !before || news.server !== before.server || news.channel !== before.channel) {
        speaking.clear();
        gaps = [];
      }
      if (!news && before) sound.end();
      screens.changed(before);
      if (!news || (toWatch && !isIn(toWatch.server, toWatch.channel))) { if (!coming) toWatch = null; } else if (toWatch && news.state === 'on') {
        const { member } = toWatch;
        toWatch = null;
        void screens.watch(member);
      }
      if (news && !before) prepareVoice();
      if (isCall(news) && isCall(before)) hearOthers(chats()?.you, news.people, before.people);
      // callChanged() lets you hear the beginning and the end of a call.
      if (!news && before?.state === 'on') { if (!isCall(before)) void play('leave'); } else if (news?.state === 'on' && before?.state !== 'on') { if (!isCall(news) || call?.state === 'on') void play('join'); }
      else if (news && before && Boolean(news.share) !== Boolean(before.share)) void play(news.share ? 'shared' : 'unshared');
      if (reason) complain(reason);
      apply();
      onChange();
    },
    /** A server has changed: who is in your channel, or what you may do there. */
    serverChanged(server, before) {
      if (talk?.server !== server.id) return;
      const [people, earlier] = [server, before].map((one) => find(one?.channels ?? [], talk.channel)?.people ?? []);
      hearOthers(server.you, people, earlier);
      apply();
      renderBar();
    },
    render() {
      renderBar();
      placeScreen();
    },
  };
}
