import { FRAME, Voice, limited, peakOf } from './sound-parts.mjs';

/**
 * What runs in the engine's own thread for sound, 375 times a second. Both parts talk directly to sound-worker.mjs, so that
 * nobody hears a gap when the page is busy.
 */

/** Cuts what the microphone hears into pieces. */
class Capture extends AudioWorkletProcessor {
  #piece = new Float32Array(FRAME);
  #at = 0;
  #to = null;
  constructor() {
    super();
    this.port.onmessage = ({ data }) => { this.#to = data.to; };
  }
  process([[input]]) {
    if (!input || !this.#to) return true;
    for (const value of input) {
      this.#piece[this.#at++] = value;
      if (this.#at < FRAME) continue;
      this.#to.postMessage(this.#piece, [this.#piece.buffer]);
      this.#piece = new Float32Array(FRAME);
      this.#at = 0;
    }
    return true;
  }
}

/** Plays all voices, and the sound of the screen you watch, which has two sides. It tells the page who can be heard, and about gaps. */
class Player extends AudioWorkletProcessor {
  #voices = new Map(); // member -> Voice
  #gains = {};
  #gain = 1;
  #talking = new Set();
  #tones = null; // { sides, from }
  #toneGain = 1;
  constructor() {
    super();
    this.port.onmessage = ({ data: { from, gain, gains, people, tone, toneGain } }) => {
      if (from) from.onmessage = ({ data }) => this.#hear(data);
      if (gain !== undefined) this.#gain = gain;
      if (toneGain !== undefined) this.#toneGain = toneGain;
      if (tone !== undefined) this.#play(tone);
      for (const side of this.#tones?.sides ?? []) side.gain = this.#toneGain;
      if (gains) {
        this.#gains = gains;
        for (const [member, voice] of this.#voices) voice.gain = gains[member] ?? 1;
      }
      if (people) for (const member of this.#voices.keys()) if (!people.includes(member)) this.#voices.delete(member);
    };
  }
  /** The way from screen-in.mjs, or null once nobody watches any more. */
  #play(from) {
    this.#tones?.from.close();
    this.#tones = from && { from, sides: [new Voice(), new Voice()] };
    if (!from) return;
    const { sides } = this.#tones;
    from.onmessage = ({ data }) => {
      const loudest = data && Math.max(...data.map(peakOf));
      sides.forEach((side, index) => { if (data) side.push(data[index], currentTime, loudest); else side.pause(); });
    };
  }
  /** `samples` is null for a pause. */
  #hear({ member, samples }) {
    let voice = this.#voices.get(member);
    if (!voice) {
      this.#voices.set(member, voice = new Voice());
      voice.gain = this.#gains[member] ?? 1;
      voice.patient = member === 0; // yourself in a test
    }
    if (samples) voice.push(samples, currentTime);
    else voice.pause();
  }
  process(inputs, [[output, right]]) {
    for (const [member, voice] of this.#voices) {
      voice.addTo(output);
      if (voice.gaps) {
        if (member !== 0) this.port.postMessage({ gap: true });
        voice.gaps = 0;
      }
      if (voice.talking === this.#talking.has(member)) continue;
      if (voice.talking) this.#talking.add(member);
      else this.#talking.delete(member);
      this.port.postMessage({ member, on: voice.talking });
    }
    for (const member of this.#talking) if (!this.#voices.has(member)) this.#talking.delete(member);
    right?.set(output);
    [output, right].forEach((side, index) => {
      if (!side) return;
      this.#tones?.sides[index].addTo(side);
      for (let i = 0; i < side.length; i++) side[i] = limited(side[i] * this.#gain);
    });
    return true;
  }
}

registerProcessor('capture', Capture);
registerProcessor('player', Player);
