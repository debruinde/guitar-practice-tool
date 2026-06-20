// Offline WSOLA time-stretch worker (module worker).
// Receives a stem's stereo channel data + target tempo, returns the time-stretched
// channels. Keeps pitch unchanged (no pitch-shift), so slowed audio stays clear.
import { SoundTouch, SimpleFilter } from "./soundtouch.js";

// Feeds SoundTouch from plain Float32 channel arrays (workers have no AudioBuffer).
class ChannelSource {
  constructor(left, right) {
    this.left = left;
    this.right = right;
    this.length = left.length;
  }
  extract(target, numFrames, position = 0) {
    const { left, right, length } = this;
    for (let i = 0; i < numFrames; i++) {
      const j = i + position;
      target[i * 2] = j < length ? left[j] : 0;
      target[i * 2 + 1] = j < length ? right[j] : 0;
    }
    return Math.min(numFrames, length - position);
  }
}

function stretch(left, right, tempo) {
  const st = new SoundTouch();
  st.tempo = tempo; // tempo < 1 → slower / longer
  const filter = new SimpleFilter(new ChannelSource(left, right), st);

  const BUF = 8192;
  const interleaved = new Float32Array(BUF * 2);
  const cap = Math.ceil(left.length / tempo) + BUF; // expected output length + slack
  const outL = new Float32Array(cap);
  const outR = new Float32Array(cap);

  let w = 0;
  let n;
  while ((n = filter.extract(interleaved, BUF)) > 0) {
    for (let i = 0; i < n; i++) {
      outL[w] = interleaved[i * 2];
      outR[w] = interleaved[i * 2 + 1];
      w++;
    }
  }
  return [outL.subarray(0, w), outR.subarray(0, w)];
}

self.onmessage = (e) => {
  const { id, left, right, tempo } = e.data;
  try {
    const [oL, oR] = stretch(left, right, tempo);
    // Copy out of the subarray views into standalone buffers we can transfer.
    const L = oL.slice();
    const R = oR.slice();
    self.postMessage({ id, left: L, right: R }, [L.buffer, R.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
