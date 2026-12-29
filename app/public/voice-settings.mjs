import { ask } from './api.mjs';
import { $, complain, el, paintRange, setText } from './dom.mjs';
import { partsOf } from './shared/shortcuts.mjs';
import { deviceNames } from './sound.mjs';

/** The category "Voice" of the settings: microphone, speakers, a test, and what of your sound is sent. */

const LEAST = -80; // decibels, the left end of the meter and of the slider on it
const MOST = -10;
const partOf = (level) => Math.max(0, Math.min(1, (level - LEAST) / (MOST - LEAST)));
const USUAL = -45; // where the slider begins
const SILENT = 500; // milliseconds without news, then the microphone is off
const HINT = 'Say something. As soon as you pause, you hear it the way others do.';
const NOISE = {
  strong: 'Only voices stay. Your PC takes out the keyboard, fans and other noise by itself.',
  light: 'Takes out even noise, such as a fan. Your voice stays closer to the original.',
  off: 'Everything stays, for music for example.',
};

/** `settings()` gives what is saved. `voice` is the page's part for voice channels, see voice.mjs. `holdKey()` is the key for push to talk or null, and `chooseKey()` leads to where it's chosen. */
export function createVoiceSettings({ settings, save, voice, holdKey, chooseKey }) {
  const section = $('settings-voice');
  const meter = $('voice-meter');
  let testing = false;
  let heard = null; // the timer that begins again with every piece from the microphone
  let saving = null;
  let wish = {};

  /** Works at once, and is saved a moment after the last change. */
  function change(more) {
    Object.assign(settings(), more);
    Object.assign(wish, more);
    voice.change(more);
    render();
    clearTimeout(saving);
    saving = setTimeout(async () => {
      const sent = wish;
      wish = {};
      try { save((await ask('voice/settings', sent)).voice); } catch (error) { complain(error); }
    }, 300);
  }

  /** A device that isn't plugged in stays chosen. Until it's back, the one from Windows is used. */
  async function listDevices() {
    for (const [kind, name] of [['audioinput', 'input'], ['audiooutput', 'output']]) {
      const names = await deviceNames(kind).catch(() => []);
      const chosen = settings()[name];
      const options = [['', 'The one Windows uses'], ...names.map((label) => [label, label]), ...chosen && !names.includes(chosen) ? [[chosen, `${chosen} (not connected)`]] : []];
      const node = $(`voice-${name}`);
      node.replaceChildren(...options.map(([value, label]) => Object.assign(el('option', '', label), { value })));
      node.value = chosen ?? '';
    }
  }

  function render() {
    const now = settings();
    for (const name of ['input', 'output']) {
      $(`voice-${name}`).value = now[name] ?? '';
      paintRange($(`voice-${name}-volume`), now[`${name}Volume`]);
      setText($(`voice-${name}-value`), `${now[`${name}Volume`]}%`);
    }
    const [auto, key] = [now.gate === null, holdKey()];
    setText($('voice-hold-text'), key ? `The others only hear you while you hold ${partsOf(key).join(' + ')}.` : 'The others only hear you while you hold a key.');
    setText($('voice-hold'), key ? 'Change' : 'Choose a key');
    $('voice-auto').checked = auto;
    $('voice-auto').disabled = $('voice-gate').disabled = Boolean(key);
    setText($('voice-auto-text'), key ? 'With push to talk, this doesn’t count. Your key decides what is sent.' : !auto ? 'Only what is louder than the mark is sent. Move it to the right if others hear too much.' :
      now.noise === 'off' ? 'Only what is louder than your room is sent. With noise removal, CaelisLux can tell speech from other sounds.' : 'Only speech is sent. The keyboard, the mouse and other sounds stay out.');
    const gate = $('voice-gate');
    gate.hidden = auto;
    if (!auto) {
      if (document.activeElement !== gate) gate.value = now.gate;
      meter.style.setProperty('--gate', partOf(now.gate));
      gate.setAttribute('aria-valuetext', `${now.gate} decibels`);
    }
    meter.classList.toggle('by-hand', !auto);
    $('voice-noise').value = now.noise;
    setText($('voice-noise-text'), NOISE[now.noise]);
    $('voice-echo').checked = now.echo;
    $('voice-boost').checked = now.boost;
    $('voice-louder').checked = now.louder;
    $('voice-deafScreens').checked = now.deafScreens;
    renderMeter();
    if (isShown()) voice.watch(onLevel);
  }
  const isShown = () => $('settings-panel').open && !section.hidden;
  function renderMeter() {
    const on = testing || heard !== null;
    meter.classList.toggle('on', on);
    setText($('voice-meter-text'), testing && holdKey() ? 'For the test, you don’t need your key.' : on ? 'What is green is sent.' : 'Press “Test” or talk in a voice channel to see how loud you are.');
  }

  function show({ level, open }) {
    meter.style.setProperty('--level', partOf(level));
    meter.classList.toggle('open', open);
  }
  function onLevel(news) {
    if (!isShown()) {
      voice.watch(null);
      if (testing) void setTest(false);
      return;
    }
    clearTimeout(heard);
    heard = setTimeout(() => { heard = null; show({ level: LEAST, open: false }); renderMeter(); }, SILENT);
    show(news);
    renderMeter();
    if (testing) setText($('voice-test-text'), news.playing ? 'This is how you sound.' : HINT);
  }
  async function setTest(on) {
    testing = on;
    show({ level: LEAST, open: false });
    renderMeter();
    setText($('voice-test'), on ? 'Stop' : 'Test');
    setText($('voice-test-text'), HINT);
    if (on) voice.watch(onLevel);
    try { await voice.test(on); } catch (error) { if (on) { complain(error); void setTest(false); } }
  }

  $('voice-hold').addEventListener('click', chooseKey);
  $('voice-test').addEventListener('click', () => setTest(!testing));
  $('settings-panel').addEventListener('close', () => { if (testing) void setTest(false); });
  for (const name of ['input', 'output']) {
    $(`voice-${name}`).addEventListener('change', ({ target }) => change({ [name]: target.value || null }));
    $(`voice-${name}-volume`).addEventListener('input', ({ target }) => change({ [`${name}Volume`]: Number(target.value) }));
  }
  for (const name of ['louder', 'deafScreens']) $(`voice-${name}`).addEventListener('change', ({ target }) => change({ [name]: target.checked }));
  $('voice-auto').addEventListener('change', ({ target }) => change({ gate: target.checked ? null : USUAL }));
  $('voice-gate').addEventListener('input', ({ target }) => change({ gate: Number(target.value) }));
  $('voice-echo').addEventListener('change', ({ target }) => change({ echo: target.checked }));
  $('voice-noise').addEventListener('change', ({ target }) => change({ noise: target.value }));
  $('voice-boost').addEventListener('change', ({ target }) => change({ boost: target.checked }));
  $('tab-voice').addEventListener('click', () => { void listDevices(); voice.watch(onLevel); });
  navigator.mediaDevices?.addEventListener('devicechange', () => { if ($('settings-panel').open) void listDevices(); });

  return { render, listDevices };
}
