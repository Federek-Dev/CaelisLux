import { ask } from './api.mjs';
import { choices, closeDialog, form, makeSwitch, openDialog } from './dialogs.mjs';
import { $, button, complain, el, icon, inform, paintRange, setText } from './dom.mjs';
import { makeMovable } from './dragging.mjs';
import { openMenu } from './menu.mjs';
import { RATE } from './sound-parts.mjs';

/**
 * Screens in voice channels: choosing what to show, and watching someone else's. The pictures take the way through
 * screen-out.mjs and screen-in.mjs, each in a thread of its own, and never through here.
 */

const SOON = 15_000; // ms in which a screen that has ended comes back by itself
const LOUDEST = 200; // percent. 100 is as loud as the other person hears it, and in the middle of the slider
const IDLE = 2500; // ms without the mouse until the buttons on a large picture are gone
const KEEP = 100; // pieces of sound, one second. The engine keeps only a tenth of that, so the rest was lost whenever a game kept this PC busy
const FADE = 0.02; // seconds, or the sound of the PC would click when it's switched
const inApp = () => document.body.classList.contains('desktop-app');
/**
 * The sound of the PC comes at the rate of its speakers, and often that isn't ours. While it's switched off, silence takes its
 * place right here, so nothing of it is packed or sent: { track, on, set(on), close }.
 */
function convert(track, on) {
  const context = new AudioContext({ sampleRate: RATE, sinkId: { type: 'none' } });
  const out = new MediaStreamAudioDestinationNode(context, { channelCount: 2 });
  const gate = new GainNode(context, { gain: Number(on) });
  new MediaStreamAudioSourceNode(context, { mediaStream: new MediaStream([track]) }).connect(gate).connect(out);
  return {
    track: out.stream.getAudioTracks()[0], on,
    set(next) {
      this.on = next;
      const now = context.currentTime;
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(Number(next), now + FADE);
    },
    close: () => context.close().catch(() => {}),
  };
}
const address = (line) => `${location.origin.replace('http', 'ws')}${line}`;
const PROBLEMS = {
  NotAllowedError: null, // whoever closes the browser's own window has changed their mind
  AbortError: 'This window can’t be shared any more. Choose another one.',
};

/**
 * `talk()` is the voice channel you're in, with what you share and watch there. `nameOf(member, place)` is someone in it. `sound` is
 * from sound.mjs. `settings()` has the last choices, and `onChange()` draws the page again. `back()` shows the voice channel.
 * `volumes`: how loud you hear the screens of each person, in percent: of(member, place), and set(member, volume, place), which
 * gives a function that saves it. `place` is a server or the private chats, and without it, the one where you're talking.
 */
export function createScreens({ talk, nameOf, sound, settings, onChange, back, volumes }) {
  let shown = null; // what you share: { stream, worker, video, music }
  let stage = null; // what you watch: { member, node, … }. With `own`, it's your own screen
  let ended = null; // { member, until }: someone whose screen you were watching
  const hushed = new Set(); // 'place member': whose screens you've muted. It ends with CaelisLux, and the volume stays as it was
  /** The small picture stays where you put it, also after a restart. */
  const putFloat = makeMovable($('screen-float'), (place) => {
    settings().place = place;
    ask('voice/settings', { screen: settings() }).catch(complain);
  });

  // ---- Your screen ----

  function stopCapture() {
    if (!shown) return;
    const { stream, worker, video, music } = shown;
    shown = null;
    if (stage?.own) closeStage();
    worker?.terminate();
    music?.close();
    video.srcObject = null;
    for (const track of stream.getTracks()) { track.onended = null; track.stop(); }
  }
  function stop() {
    stopCapture();
    if (talk()?.share) ask('screen/stop').catch(() => {});
    onChange();
  }

  /** The sound of your PC, while you go on sharing. It's always captured with the picture, because the browser engine can't add it later. */
  function toggleMusic() {
    const { music } = shown ?? {};
    if (!music) return;
    music.set(settings().sound = !music.on);
    ask('voice/settings', { screen: settings() }).catch(complain);
    onChange();
  }
  /** The button for it, in the bar and on your own large screen. */
  function paintMusic(node) {
    node.hidden = !shown;
    if (!shown) return;
    const { music } = shown;
    const symbol = music?.on ? 'speaker' : 'speaker-off';
    if (node.dataset.symbol !== symbol) {
      node.dataset.symbol = symbol;
      node.replaceChildren(icon(symbol));
    }
    node.classList.toggle('sending', Boolean(music?.on));
    node.classList.toggle('faint', !music);
    node.disabled = !music;
    node.ariaLabel = node.title = !music ? 'There’s no sound of your PC to send' : music.on ? 'Stop sending the sound of your PC' : 'Also send the sound of your PC';
  }

  /** Has to come soon after a click, or the browser engine refuses. `source` is from the window's own list. */
  async function begin(source, { height, rate, sound: withSound }) {
    if (typeof VideoEncoder === 'undefined' || typeof MediaStreamTrackProcessor === 'undefined') throw new Error('This browser can’t share a screen. The CaelisLux app, Chrome and Edge can.');
    const capture = async (audible) => {
      if (source) await ask('screen/choose', { source, sound: audible });
      return navigator.mediaDevices.getDisplayMedia({ video: { height: { max: height }, width: { max: height * 16 / 9 }, frameRate: { ideal: rate, max: rate } },
        // Without the sound of this page, or the others would hear themselves.
        audio: audible && { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2, sampleRate: 48_000, restrictOwnAudio: true }, systemAudio: audible ? 'include' : 'exclude', selfBrowserSurface: 'exclude' });
    };
    let stream;
    try {
      // Without speakers there may be no sound to capture, and then the engine gives no picture either.
      stream = await capture(true).catch((error) => { if (error.name === 'NotAllowedError') throw error; return capture(false); });
    } catch (error) {
      if (error.name in PROBLEMS && !PROBLEMS[error.name]) return;
      throw new Error(PROBLEMS[error.name] ?? 'This can’t be shared at the moment. Choose something else.');
    }
    stopCapture();
    const [picture] = stream.getVideoTracks();
    const [sounds] = stream.getAudioTracks();
    const video = Object.assign(el('video'), { muted: true, autoplay: true, playsInline: true, srcObject: new MediaStream([picture]) });
    const mine = shown = { stream, video, worker: null, music: sounds ? convert(sounds, withSound) : null };
    picture.onended = () => { stop(); inform('You’re not sharing your screen any more, because that window was closed.'); };
    try {
      const { line } = await ask('screen/share');
      if (shown !== mine) return;
      if (!line) return void stopCapture();
      const worker = mine.worker = new Worker('/screen-out.mjs', { type: 'module' });
      worker.onmessage = ({ data: { broken } }) => {
        if (shown !== mine) return;
        stop();
        if (broken) complain('This PC can’t turn a screen into a video.');
      };
      const pictures = new MediaStreamTrackProcessor({ track: picture }).readable;
      const tones = mine.music && new MediaStreamTrackProcessor({ track: mine.music.track, maxBufferSize: KEEP }).readable;
      worker.postMessage({ line: address(line), pictures, tones, wish: { height, rate } }, [pictures, tones].filter(Boolean));
      if (withSound && !sounds) inform(inApp() ? 'The others see your screen, but there’s no sound of your PC to send. Are speakers or headphones connected?' : 'The others see your screen, but your browser doesn’t give the sound of your PC. Share again and allow it there.');
    } catch (error) {
      if (shown === mine) stopCapture();
      throw error;
    }
    onChange();
  }

  /** The window for choosing. In a browser, the browser lists the windows itself. */
  function choose() {
    const wish = { ...settings() };
    const list = el('div', 'source-list');
    list.setAttribute('role', 'radiogroup');
    list.ariaLabel = 'What to share';
    let source = null;
    const note = el('p', 'field-help source-note');
    const quality = choices('Size', [['720p', 720], ['1080p', 1080]], wish.height, (height) => { wish.height = height; });
    const goodFor = el('span', 'choice-hint');
    const setRate = (rate) => { wish.rate = rate; setText(goodFor, { 15: 'good for text', 30: 'good for most things', 60: 'good for games' }[rate]); };
    const motion = choices('Frame rate', [['15 FPS', 15], ['30 FPS', 30], ['60 FPS', 60]], wish.rate, setRate);
    motion.nodes[0].append(goodFor);
    setRate(wish.rate);
    const withSound = makeSwitch('share-sound', 'Also send the sound of your PC', 'Everything you hear, except for CaelisLux. You can switch it while you share', (on) => { wish.sound = on; });
    withSound.input.checked = wish.sound;
    const node = form([...inApp() ? [list, note] : [], el('div', 'share-options', el('div', '', ...quality.nodes), el('div', '', ...motion.nodes)), el('div', 'sheet-card', withSound.node)], 'Share', async (leave) => {
      if (inApp() && !source) throw new Error('Choose a window or a screen first.');
      Object.assign(settings(), wish);
      ask('voice/settings', { screen: wish }).catch(complain);
      await begin(source, wish);
      leave();
    }, button('button button-secondary', 'Cancel', closeDialog));
    node.classList.add('share-form');
    openDialog('Share your screen', node);
    if (inApp()) void fill();

    function pick(one, tile) {
      source = one.id;
      for (const other of list.querySelectorAll('.source')) other.setAttribute('aria-checked', String(other === tile));
      setText(note, one.id.startsWith('screen') ? 'Everyone who watches sees all that’s on this screen, also messages that pop up.' : 'Only this window is shown, also when something else is in front of it.');
    }
    async function fill() {
      list.replaceChildren(el('p', 'source-wait', 'Looking for your windows…'));
      let sources = [];
      try { ({ sources } = await ask('screen/sources')); } catch (error) { complain(error); }
      if (!list.isConnected) return;
      const screens = sources.filter(({ id }) => id.startsWith('screen'));
      const make = (one, index) => {
        const tile = button('source', '', () => pick(one, tile));
        const name = one.id.startsWith('screen') ? (screens.length > 1 ? `Screen ${index + 1}` : 'Your whole screen') : one.name;
        tile.append(Object.assign(el('img', 'source-picture'), { src: one.picture, alt: '' }), el('span', 'source-name', one.icon ? Object.assign(el('img'), { src: one.icon, alt: '' }) : icon('screen'), el('span', '', name)));
        tile.setAttribute('role', 'radio');
        tile.setAttribute('aria-checked', 'false');
        tile.title = name;
        tile.addEventListener('dblclick', () => node.requestSubmit());
        return tile;
      };
      list.replaceChildren(...sources.length ? [...screens.map(make), ...sources.filter((one) => !screens.includes(one)).map(make)] : [el('p', 'source-wait', 'Nothing was found that can be shared.')]);
      setText(note, sources.length ? 'Minimized windows aren’t in the list. Open them first.' : '');
      list.querySelector('.source')?.focus();
    }
  }

  // ---- Muting a screen ----

  const keyOf = (member, place = talk()?.server) => `${place} ${member}`;
  /** How loud you hear someone's screen now, in percent. */
  const heard = (member, place) => (hushed.has(keyOf(member, place)) ? 0 : volumes.of(member, place));
  function setHushed(member, on, place = talk()?.server) {
    if (on) hushed.add(keyOf(member, place));
    else hushed.delete(keyOf(member, place));
    if (!on && !heard(member, place)) volumes.set(member, 100, place)(); // the slider was all the way down
    if (stage && !stage.own && stage.member === member && talk()?.server === place) {
      sound.setTone(heard(member) / 100);
      stage.paintVolume();
    }
    onChange();
  }
  /** What a right click on a screen offers. On your own, it's the sound that you send. */
  function menu(event, node, member, { own = false, place } = {}) {
    event.preventDefault();
    event.stopPropagation(); // what is around it has a menu of its own
    if (own && !shown?.music) return;
    const [name, silent] = [own ? 'Your screen' : `${nameOf(member, place)}’s screen`, !own && !heard(member, place)];
    // The buttons on a large picture stay while one of them has the focus, so only the keyboard gets it back there.
    const focus = node.matches('button') ? node : node.contains(document.activeElement) ? document.activeElement : null;
    openMenu(event, node, name, [{ title: name }, own ? { icon: shown.music.on ? 'speaker-off' : 'speaker', label: shown.music.on ? 'Stop sending the sound of your PC' : 'Also send the sound of your PC', action: toggleMusic }
      : { icon: silent ? 'voice' : 'voice-off', label: silent ? 'Unmute' : 'Mute', action: () => setHushed(member, !silent, place) }], { focus });
  }

  // ---- The large picture ----

  /** `picture` is what shows it: for your own screen, a video that comes straight from there and not from the server. */
  function makeStage(member, picture, own = false) {
    picture.setAttribute('role', 'img');
    const note = el('p', 'stage-note', 'Loading the picture…');
    note.hidden = own;
    const [title, mark] = [el('span', 'stage-name'), el('span', 'stage-muted', icon('voice-off'))];
    Object.assign(mark, { hidden: true, title: 'Muted' });
    const eyes = el('span', 'stage-count');
    const range = Object.assign(el('input'), { type: 'range', min: 0, max: LOUDEST, step: 5, ariaLabel: 'Volume of this screen' });
    const percent = el('output', 'range-value');
    const mute = button('icon-button', '', () => setHushed(member, Boolean(heard(member))));
    const loud = el('div', 'stage-volume', mute, range, percent);
    const [large, end, home, quit] = [['expand', 'Full screen', fill], ['close', own ? 'Make it small again' : 'Stop watching', leave], ['prev', 'Back to the voice channel', back], ['screen-off', 'Stop sharing', stop]].map(([symbol, label, act]) => {
      const node = button('icon-button', '', act);
      node.append(icon(symbol));
      node.ariaLabel = node.title = label;
      return node;
    });
    home.classList.add('stage-back');
    const music = button('icon-button', '', toggleMusic);
    large.classList.add('stage-large');
    const node = el('div', 'screen-stage', picture, note, el('div', 'stage-bar', title, mark, eyes, el('span', 'spacer'), ...own ? [music, quit] : [loud, home], large, end));
    const mine = { member, own, node, picture, note, title, eyes, music, worker: null, idle: null };

    function fill() {
      if (document.fullscreenElement) void document.exitFullscreen();
      else node.requestFullscreen().catch(() => {});
    }
    function wake() {
      node.classList.remove('idle');
      clearTimeout(mine.idle);
      mine.idle = setTimeout(() => node.classList.add('idle'), IDLE);
    }
    node.addEventListener('pointermove', wake);
    node.addEventListener('focusin', wake);
    picture.addEventListener('dblclick', fill);
    picture.addEventListener('click', () => { if (node.parentElement === $('screen-float')) back(); });
    node.addEventListener('contextmenu', (event) => menu(event, node, member, { own }));
    mine.paintVolume = () => {
      const volume = heard(member);
      paintRange(range, volume);
      setText(percent, `${volume}%`);
      mark.hidden = own || volume > 0;
      mute.replaceChildren(icon(volume ? 'voice' : 'voice-off'));
      mute.ariaLabel = mute.title = volume ? 'Mute this screen' : 'Unmute this screen';
    };
    let saving = null;
    mine.paintVolume();
    range.addEventListener('input', () => {
      const volume = Number(range.value);
      hushed.delete(keyOf(member));
      clearTimeout(saving);
      saving = setTimeout(volumes.set(member, volume), 250);
      mine.paintVolume();
      sound.setTone(volume / 100);
    });
    wake();
    return mine;
  }
  function closeStage() {
    if (!stage) return;
    const { node, own, picture, worker, idle } = stage;
    stage = null;
    clearTimeout(idle);
    worker?.terminate();
    if (own) picture.srcObject = null;
    if (document.fullscreenElement === node) void document.exitFullscreen();
    node.remove();
    sound.endTone();
  }
  function leave() {
    ended = null;
    const wasOwn = stage?.own;
    closeStage();
    if (!wasOwn) ask('screen/leave').catch(() => {});
    onChange();
  }
  const setShape = (node, width, height) => node.style.setProperty('--shape', Math.max(1, Math.min(2.4, width / height)).toFixed(4)); // with bars at its sides if it's narrower
  /** Your own screen, as large as the others see it. */
  function watchOwn(member) {
    if (!shown || stage?.own) return;
    if (stage) leave();
    const video = Object.assign(el('video'), { muted: true, autoplay: true, playsInline: true, srcObject: shown.video.srcObject });
    const mine = stage = makeStage(member, video, true);
    video.addEventListener('resize', () => { if (video.videoWidth) setShape(mine.node, video.videoWidth, video.videoHeight); });
    onChange();
  }
  async function watch(member, { quiet = false } = {}) {
    if (stage?.member === member) return undefined;
    ended = null;
    closeStage();
    if (typeof VideoDecoder === 'undefined') return complain('This browser can’t show screens. The CaelisLux app, Chrome and Edge can.');
    const mine = stage = makeStage(member, Object.assign(el('canvas'), { width: 16, height: 9 }));
    onChange();
    try {
      const { line } = await ask('screen/watch', { member });
      if (stage !== mine) return undefined;
      if (!line) throw new Error('This didn’t work. Try again.');
      const worker = mine.worker = new Worker('/screen-in.mjs', { type: 'module' });
      worker.onmessage = ({ data: { playing, newer, lost, size } }) => {
        if (stage !== mine) return;
        if (size) setShape(mine.node, size.width, size.height);
        if (lost) setTimeout(() => { if (stage === mine) leave(); }, 1000); // mostly they've stopped sharing, and the news about it may come a moment later
        if (newer) setText(mine.note, 'Your CaelisLux is too old for this screen. Update it to watch.');
        if (playing !== undefined) mine.note.hidden = playing;
        if (playing === false) setText(mine.note, 'Waiting for the picture…');
      };
      const paper = mine.picture.transferControlToOffscreen();
      const tones = sound.beginTone(heard(member) / 100);
      worker.postMessage({ line: address(line), canvas: paper, sound: tones }, [paper, tones]);
    } catch (error) {
      if (stage === mine) { closeStage(); onChange(); }
      if (!quiet) complain(error);
    }
    return undefined;
  }

  return {
    choose, stop, watch, watchOwn, leave, toggleMusic, paintMusic, menu,
    isSilent: (member, place) => !heard(member, place),
    get sharing() { return Boolean(shown || talk()?.share); },
    get watched() { return stage?.member ?? null; },
    get preview() { return shown?.video ?? null; },
    /** The local part says what counts: you may have been stopped, or the other one has. */
    changed(before) {
      const now = talk();
      if (shown?.worker && !now?.share) stopCapture();
      if (stage && !stage.own && (!now || (before?.watch && !now.watch && before.watch.member === stage.member))) {
        const { member } = stage;
        closeStage();
        if (!now) return;
        ended = { member, until: Date.now() + SOON, seen: false };
        inform(`${nameOf(member)} has stopped sharing.`);
      }
    },
    /** They lost the connection for a moment, or chose another window. `people` are those in your voice channel. */
    again(people) {
      if (!ended || stage) return;
      const isSharing = people.some(({ member, sharing }) => sharing && member === ended.member);
      if (Date.now() > ended.until || !talk()) ended = null;
      else if (!isSharing) ended.seen = true; // until then, the list is only not up to date yet
      else if (ended.seen) void watch(ended.member, { quiet: true });
    },
    /**
     * Puts the picture on the page of the voice channel, or on top of the page while you look at something else. You know what's on
     * your own screen, so that one waits on the page. `viewers` are the names of those who watch it.
     */
    render(room, viewers) {
      const float = $('screen-float');
      const home = room || stage?.own ? $('voice-stage') : float;
      if (stage && stage.node.parentElement !== home && document.fullscreenElement !== stage.node) {
        home.append(stage.node);
        if (stage.own) void stage.picture.play().catch(() => {}); // it stops when it's moved
      }
      $('voice-stage').hidden = !stage || !room;
      float.hidden = !stage || room || stage.own;
      if (!stage) return;
      putFloat(settings().place);
      const name = stage.own ? 'Your screen' : `${nameOf(stage.member)}’s screen`;
      setText(stage.title, name);
      paintMusic(stage.music);
      stage.picture.ariaLabel = name;
      stage.eyes.hidden = viewers.length < (stage.own ? 1 : 2);
      stage.eyes.replaceChildren(icon('eye'), String(viewers.length));
      stage.eyes.title = `Watching: ${viewers.join(', ')}`;
    },
  };
}
