import { FRAME, RATE } from './sound-parts.mjs';

/**
 * Tells speech from noise, and takes the noise out: RNNoise, a small neural network by Xiph and Mozilla, see app/licences/rnnoise.txt.
 * It runs here in the app, so nobody else hears what it hears. The module can only compute: it gets no way to files or the network.
 */

const PART = 480; // samples, 10 ms. That's what RNNoise takes at once
const SIZE = 32_768; // it expects numbers with 16 bits
const WHERE = 4; // bytes for one number

/** `source` is the module: its bytes, or a `Response` with them. */
export async function createFilter(source) {
  let memory = null;
  const outside = {
    env: {
      __assert_fail() { throw new Error('RNNoise has stopped.'); },
      /** It asks for more memory, at the start only. */
      emscripten_resize_heap(bytes) {
        try { memory.grow(Math.ceil((bytes - memory.buffer.byteLength) / 65_536)); } catch { return 0; }
        return 1;
      },
    },
    wasi_snapshot_preview1: { fd_write: () => 0 }, // what it would print
  };
  const { instance: { exports: rnnoise } } = await (source instanceof Uint8Array ? WebAssembly.instantiate(source, outside) : WebAssembly.instantiateStreaming(source, outside));
  memory = rnnoise.memory;
  rnnoise.emscripten_stack_init();
  rnnoise.__wasm_call_ctors();
  const [state, place] = [rnnoise.rnnoise_create(0), rnnoise.malloc(PART * WHERE)];
  if (!state || !place || rnnoise.rnnoise_get_frame_size() !== PART || RATE !== 48_000 || FRAME % PART) throw new Error('RNNoise doesn’t work here.');
  const part = new Float32Array(memory.buffer, place, PART);

  /**
   * One piece of sound. Gives how likely it's speech, from 0 to 1, and the same piece without the noise. That one comes 10 ms
   * later than it went in.
   */
  return (samples) => {
    const clean = new Float32Array(samples.length);
    let speech = 0;
    for (let at = 0; at < samples.length; at += PART) {
      for (let i = 0; i < PART; i++) part[i] = samples[at + i] * SIZE;
      speech = Math.max(speech, rnnoise.rnnoise_process_frame(state, place, place));
      for (let i = 0; i < PART; i++) clean[at + i] = part[i] / SIZE;
    }
    return { speech, clean };
  };
}
