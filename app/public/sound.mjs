import { RATE } from './sound-parts.mjs';
import { setSpeaker } from './sounds.mjs';

/**
 * The microphone and the speakers for voice channels. This part opens and closes them. The sound itself takes the way through
 * sound-worklet.mjs and sound-worker.mjs and never through here.
 */

const PROBLEMS = {
  NotFoundError: 'No microphone was found. You can still listen.',
  NotAllowedError: 'CaelisLux isn’t allowed to use your microphone. Windows has a switch for it: Settings, Privacy & security, Microphone. You can still listen.',
  NotReadableError: 'Your microphone can’t be used at the moment. Maybe another app is using it. You can still listen.',
};
const SELF = 0; // your own voice in a test, see sound-worker.mjs

const devices = async (kind) => (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === kind);
const isStandIn = ({ deviceId }) => ['default', 'communications', ''].includes(deviceId);
/** Which microphones ('audioinput') or speakers ('audiooutput') there are, by name. */
export const deviceNames = async (kind) => [...new Set((await devices(kind)).filter((device) => !isStandIn(device)).map(({ label }) => label))].filter(Boolean);

/**
 * `onSpeaking(member, on)`: someone can be heard now, or not any more. Null is you. `onLost()`: the connection to the local part
 * has ended. `onMicrophone(problem)`: it was opened (null), or why it can't be. `onLevel({ level, open, playing })`: how loud
 * you are and whether that's sent, while you test it or watch. `onGap()`: something of what someone said came too late.
 */
export function createSound({ onSpeaking, onLost, onMicrophone, onLevel, onGap }) {
  let engine = null; // { context, worker, capture, player }
  let microphone = null; // { stream, source, key }
  let queue = Promise.resolve(); // everything that takes time happens one after the other
  let wishes = { input: null, output: null, inputVolume: 100, outputVolume: 100, gate: null, echo: true, noise: 'strong', boost: true, hold: false };
  let talk = null; // { muted, deaf }
  let address = null; // of the line to the local part
  let testing = false;
  let watching = false;
  let filtered = true; // RNNoise works here
  let holding = false; // your key for push to talk
  let gains = {};
  let sink = null;
  let early = null; // the sound of a screen that is there before the speakers are: { tone, toneGain }

  const inOrder = (work) => { queue = queue.then(work, work); return queue; };

  async function start() {
    // An older browser, for the version that runs in one.
    if (typeof AudioEncoder === 'undefined' || typeof AudioWorkletNode === 'undefined') throw new Error('This browser can’t do voice channels. The CaelisLux app, Chrome and Edge can.');
    const context = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
    try {
      await context.audioWorklet.addModule('/sound-worklet.mjs');
      const capture = new AudioWorkletNode(context, 'capture', { channelCount: 1, channelCountMode: 'explicit', outputChannelCount: [1] });
      const player = new AudioWorkletNode(context, 'player', { numberOfInputs: 0, outputChannelCount: [2] });
      const worker = new Worker('/sound-worker.mjs', { type: 'module' });
      const [said, heard] = [new MessageChannel(), new MessageChannel()];
      capture.port.postMessage({ to: said.port1 }, [said.port1]);
      worker.postMessage({ from: said.port2, to: heard.port1 }, [said.port2, heard.port1]);
      player.port.postMessage({ from: heard.port2 }, [heard.port2]);
      player.port.onmessage = ({ data: { member, on, gap } }) => { if (!talk) return; if (gap) onGap(); else if (member !== SELF) onSpeaking(member, on); };
      worker.onmessage = ({ data }) => {
        if (data.lost) { if (data.lost === address) onLost(); } else if (data.speaking !== undefined) { if (talk && !testing) onSpeaking(null, data.speaking); } else if (data.noFilter) {
          filtered = false;
          void update().catch(() => {});
        } else if (testing || watching) onLevel(data);
      };
      worker.onerror = () => { if (talk) onLost(); };
      capture.connect(context.destination); // it's silent, but only what is connected runs
      player.connect(context.destination);
      engine = { context, worker, capture, player };
      sink = null;
      if (early) player.port.postMessage(early, [early.tone]);
      early = null;
    } catch (error) {
      void context.close();
      throw error;
    }
  }
  function stop() {
    release();
    engine?.worker.terminate();
    void engine?.context.close();
    engine = null;
  }

  function release() {
    if (!microphone) return;
    microphone.source.disconnect();
    for (const track of microphone.stream.getTracks()) { track.onended = null; track.stop(); }
    microphone = null;
  }
  /** The number of a device by its name, or null for the one that Windows uses. */
  async function find(kind, name) {
    const all = await devices(kind);
    const chosen = name && all.find((device) => device.label === name && !isStandIn(device));
    return { id: chosen?.deviceId ?? null, name: chosen?.label ?? all.find(({ deviceId }) => deviceId === 'default')?.label ?? '' };
  }

  /** Opens the microphone if you need it now, and another one if you've changed something. */
  async function openMicrophone() {
    if (!engine || (!testing && (!talk || (talk.muted && !microphone)))) return testing || talk ? undefined : release();
    const { id, name } = await find('audioinput', wishes.input);
    const noise = wishes.noise === 'light' || (wishes.noise === 'strong' && !filtered);
    const key = [id, name, wishes.echo, noise, wishes.boost].join();
    if (microphone?.key === key) return undefined;
    release();
    const options = { channelCount: 1, sampleRate: RATE, autoGainControl: wishes.boost, echoCancellation: wishes.echo, noiseSuppression: noise };
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { ...options, ...id && { deviceId: { exact: id } } } }); } catch (error) {
      return onMicrophone(PROBLEMS[error.name] ?? 'Your microphone doesn’t work at the moment. You can still listen.');
    }
    const source = engine.context.createMediaStreamSource(stream);
    source.connect(engine.capture);
    microphone = { stream, source, key };
    // It was unplugged, for example.
    for (const track of stream.getTracks()) track.onended = () => inOrder(() => { release(); return openMicrophone(); });
    hold();
    return onMicrophone(null);
  }
  async function openSpeakers() {
    if (!engine) return;
    const { id } = await find('audiooutput', wishes.output);
    if ((id ?? '') === (sink ?? '')) return;
    try { await engine.context.setSinkId(id ?? ''); sink = id; setSpeaker(id ?? ''); } catch { /* It stays where it is. */ }
  }
  /** While you're muted, the microphone gives nothing. */
  function hold() { for (const track of microphone?.stream.getTracks() ?? []) track.enabled = testing || (talk !== null && !talk.muted); }

  /** While you're deafened, you hear nobody. The sound of a screen stays, unless you've chosen otherwise. */
  function hush() {
    const voices = Boolean(talk?.deaf) && !testing;
    return { voices, tone: voices && wishes.deafScreens === true };
  }

  function apply() {
    if (!engine) return;
    hold();
    engine.worker.postMessage({ gain: wishes.inputVolume / 100, gate: wishes.gate, noise: wishes.noise, muted: !talk || talk.muted, hold: wishes.hold, holding, testing, watching });
    engine.player.port.postMessage({ gain: wishes.outputVolume / 100, gains, hush: hush() });
  }
  const update = () => inOrder(async () => {
    if (!talk && !testing) return stop();
    if (!engine) await start();
    apply();
    await openMicrophone();
    return openSpeakers();
  });
  navigator.mediaDevices?.addEventListener('devicechange', () => { if (engine) void update().catch(() => {}); });

  return {
    /** How you talk and hear, see readVoice() in app/server.mjs. */
    change(more) {
      wishes = { ...wishes, ...more };
      if (engine) void update().catch(() => {});
    },
    /** Begins to talk, over this line from the local part. You hear the others before your microphone is ready. `even`: see sound-worker.mjs. */
    async connect(line, state, factors = {}, even = false) {
      const mine = talk = { ...state };
      gains = factors;
      await inOrder(async () => {
        if (talk !== mine) return;
        if (!engine) await start();
        if (talk !== mine) return; // you've left while it started, and the line is gone
        engine.player.port.postMessage({ people: [] }); // whoever was heard elsewhere
        apply();
        address = `${location.origin.replace('http', 'ws')}${line}`;
        engine.worker.postMessage({ line: address, even });
      });
      void update().catch(() => {});
    },
    set(state) {
      if (!talk) return;
      Object.assign(talk, state);
      void update().catch(() => {});
    },
    /** Your key for push to talk is down, or not any more. It counts if `hold` was set with change(). */
    hold(on) {
      if (holding === on) return;
      holding = on;
      engine?.worker.postMessage({ holding });
    },
    end() {
      talk = null;
      this.hold(false);
      address = null;
      engine?.worker.postMessage({ line: null });
      void update().catch(() => {});
    },
    /** While you test it, nobody else hears you, and you hear only yourself. */
    test(on) {
      testing = on;
      return update();
    },
    /** Tells how loud you are while you talk, as in a test. */
    watch(on) {
      if (watching === on) return;
      watching = on;
      apply();
    },
    /** How loud you hear people, by their numbers. 1 is as loud as they are, and it counts for all others. */
    setGains(factors) {
      gains = factors;
      engine?.player.port.postMessage({ gains });
    },
    /** For the sound of a screen you watch: gives the way to the speakers. Right after joining, those may take a moment. */
    beginTone(toneGain) {
      const { port1, port2: tone } = new MessageChannel();
      if (engine) engine.player.port.postMessage({ tone, toneGain }, [tone]);
      else early = { tone, toneGain };
      return port1;
    },
    endTone() {
      early = null;
      engine?.player.port.postMessage({ tone: null });
    },
    setTone(toneGain) {
      if (early) early.toneGain = toneGain;
      engine?.player.port.postMessage({ toneGain });
    },
    /** Who is in the channel now. */
    setPeople(people) {
      engine?.worker.postMessage({ people });
      engine?.player.port.postMessage({ people });
    },
  };
}
