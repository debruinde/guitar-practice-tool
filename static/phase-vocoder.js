/*
 * phase-vocoder.js — pitch-shift AudioWorklet.
 *
 * Used together with an AudioBufferSourceNode whose playbackRate is set to the
 * desired tempo S (which also shifts pitch). This node shifts the pitch back by
 * 1/S, so the net result is "tempo changed, pitch preserved".
 *
 * Algorithm: Stephan M. Bernsee's smbPitchShift (the classic, freely reusable
 * phase-vocoder pitch shifter), ported to an AudioWorkletProcessor with per-channel
 * state. Original: http://blogs.zynaptiq.com/bernsee/pitch-shifting-using-the-ft/
 */

const MAX_FRAME_LENGTH = 8192;

function smbFft(buf, frameSize, sign) {
  // In-place complex FFT on interleaved [re, im, re, im, ...]. sign -1 = forward.
  for (let i = 2; i < 2 * frameSize - 2; i += 2) {
    let j = 0;
    for (let bitm = 2; bitm < 2 * frameSize; bitm <<= 1) {
      if (i & bitm) j++;
      j <<= 1;
    }
    if (i < j) {
      let t = buf[i]; buf[i] = buf[j]; buf[j] = t;
      t = buf[i + 1]; buf[i + 1] = buf[j + 1]; buf[j + 1] = t;
    }
  }
  const kmax = Math.floor(Math.log(frameSize) / Math.log(2) + 0.5);
  let le = 2;
  for (let k = 0; k < kmax; k++) {
    le <<= 1;
    const le2 = le >> 1;
    let ur = 1.0, ui = 0.0;
    const arg = Math.PI / (le2 >> 1);
    const wr = Math.cos(arg), wi = sign * Math.sin(arg);
    for (let j = 0; j < le2; j += 2) {
      for (let i = j; i < 2 * frameSize; i += le) {
        const p2r = i + le2, p2i = i + le2 + 1;
        const tr = buf[p2r] * ur - buf[p2i] * ui;
        const ti = buf[p2r] * ui + buf[p2i] * ur;
        buf[p2r] = buf[i] - tr;
        buf[p2i] = buf[i + 1] - ti;
        buf[i] += tr;
        buf[i + 1] += ti;
      }
      const tr = ur * wr - ui * wi;
      ui = ur * wi + ui * wr;
      ur = tr;
    }
  }
}

class PitchShifter {
  constructor(frameSize, osamp, sampleRate) {
    this.frameSize = frameSize;
    this.osamp = osamp;
    this.sampleRate = sampleRate;
    this.stepSize = frameSize / osamp;
    this.inFifoLatency = frameSize - this.stepSize;
    this.rover = this.inFifoLatency;

    this.gInFIFO = new Float32Array(MAX_FRAME_LENGTH);
    this.gOutFIFO = new Float32Array(MAX_FRAME_LENGTH);
    this.gFFT = new Float32Array(2 * MAX_FRAME_LENGTH);
    this.gLastPhase = new Float32Array(MAX_FRAME_LENGTH / 2 + 1);
    this.gSumPhase = new Float32Array(MAX_FRAME_LENGTH / 2 + 1);
    this.gOutputAccum = new Float32Array(2 * MAX_FRAME_LENGTH);
    this.gAnaFreq = new Float32Array(MAX_FRAME_LENGTH);
    this.gAnaMagn = new Float32Array(MAX_FRAME_LENGTH);
    this.gSynFreq = new Float32Array(MAX_FRAME_LENGTH);
    this.gSynMagn = new Float32Array(MAX_FRAME_LENGTH);
  }

  process(pitchShift, indata, outdata, n) {
    const frameSize = this.frameSize;
    const frameSize2 = frameSize / 2;
    const osamp = this.osamp;
    const stepSize = this.stepSize;
    const freqPerBin = this.sampleRate / frameSize;
    const expct = (2 * Math.PI * stepSize) / frameSize;
    const inFifoLatency = this.inFifoLatency;

    const gInFIFO = this.gInFIFO, gOutFIFO = this.gOutFIFO, gFFT = this.gFFT,
      gLastPhase = this.gLastPhase, gSumPhase = this.gSumPhase, gOutputAccum = this.gOutputAccum,
      gAnaFreq = this.gAnaFreq, gAnaMagn = this.gAnaMagn, gSynFreq = this.gSynFreq, gSynMagn = this.gSynMagn;

    for (let i = 0; i < n; i++) {
      gInFIFO[this.rover] = indata[i];
      outdata[i] = gOutFIFO[this.rover - inFifoLatency];
      this.rover++;

      if (this.rover >= frameSize) {
        this.rover = inFifoLatency;

        // analysis: windowed FFT
        for (let k = 0; k < frameSize; k++) {
          const w = -0.5 * Math.cos((2 * Math.PI * k) / frameSize) + 0.5;
          gFFT[2 * k] = gInFIFO[k] * w;
          gFFT[2 * k + 1] = 0;
        }
        smbFft(gFFT, frameSize, -1);

        for (let k = 0; k <= frameSize2; k++) {
          const real = gFFT[2 * k], imag = gFFT[2 * k + 1];
          const magn = 2 * Math.sqrt(real * real + imag * imag);
          const phase = Math.atan2(imag, real);
          let tmp = phase - gLastPhase[k];
          gLastPhase[k] = phase;
          tmp -= k * expct;
          let qpd = Math.floor(tmp / Math.PI);
          if (qpd >= 0) qpd += qpd & 1; else qpd -= qpd & 1;
          tmp -= Math.PI * qpd;
          tmp = (osamp * tmp) / (2 * Math.PI);
          tmp = k * freqPerBin + tmp * freqPerBin;
          gAnaMagn[k] = magn;
          gAnaFreq[k] = tmp;
        }

        // processing: shift bins by pitch factor
        for (let k = 0; k <= frameSize2; k++) { gSynMagn[k] = 0; gSynFreq[k] = 0; }
        for (let k = 0; k <= frameSize2; k++) {
          const index = Math.round(k * pitchShift);
          if (index <= frameSize2) {
            gSynMagn[index] += gAnaMagn[k];
            gSynFreq[index] = gAnaFreq[k] * pitchShift;
          }
        }

        // synthesis
        for (let k = 0; k <= frameSize2; k++) {
          const magn = gSynMagn[k];
          let tmp = gSynFreq[k];
          tmp -= k * freqPerBin;
          tmp /= freqPerBin;
          tmp = (2 * Math.PI * tmp) / osamp;
          tmp += k * expct;
          gSumPhase[k] += tmp;
          const phase = gSumPhase[k];
          gFFT[2 * k] = magn * Math.cos(phase);
          gFFT[2 * k + 1] = magn * Math.sin(phase);
        }
        for (let k = frameSize + 2; k < 2 * frameSize; k++) gFFT[k] = 0;
        smbFft(gFFT, frameSize, 1);

        for (let k = 0; k < frameSize; k++) {
          const w = -0.5 * Math.cos((2 * Math.PI * k) / frameSize) + 0.5;
          gOutputAccum[k] += (2 * w * gFFT[2 * k]) / (frameSize2 * osamp);
        }
        for (let k = 0; k < stepSize; k++) gOutFIFO[k] = gOutputAccum[k];
        for (let k = 0; k < frameSize; k++) gOutputAccum[k] = gOutputAccum[k + stepSize];
        for (let k = 0; k < inFifoLatency; k++) gInFIFO[k] = gInFIFO[k + stepSize];
      }
    }
  }
}

registerProcessor("phase-vocoder-processor", class extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: "pitchFactor", defaultValue: 1.0, minValue: 0.25, maxValue: 4.0, automationRate: "k-rate" }];
  }
  constructor() {
    super();
    this.frameSize = 1024;
    this.osamp = 8;
    this.shifters = [];
  }
  process(inputs, outputs, parameters) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || input.length === 0) return true;
    const pitch = parameters.pitchFactor[0];
    for (let ch = 0; ch < input.length; ch++) {
      const inCh = input[ch];
      const outCh = output[ch];
      if (!inCh) continue;
      if (pitch === 1.0) {
        outCh.set(inCh);
        continue;
      }
      if (!this.shifters[ch]) this.shifters[ch] = new PitchShifter(this.frameSize, this.osamp, sampleRate);
      this.shifters[ch].process(pitch, inCh, outCh, inCh.length);
    }
    return true;
  }
});
