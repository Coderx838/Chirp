// The carrier itself.
//
// Bytes go in, a wav comes out, the wav goes back in, the bytes come out
// again. Eight pitches do the work, three bits per pitch, one pitch every
// 15 milliseconds.

const TONE_HZ = [440.0, 587.33, 783.99, 1046.5, 1318.51, 1567.98, 2093.0, 2637.02];
const TONE_BITS = 3;
const SYMBOL_SECONDS = 0.015;
const FADE_SECONDS = 0.0015;
const LEAD_SECONDS = 0.03;
const TAIL_SECONDS = 0.05;
const PREAMBLE = [1, 4, 7, 2, 5, 0, 3, 6, 1, 4, 7, 2];

function bytesToBits(bytes) {
  const bits = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    for (let j = 7; j >= 0; j--) bits.push((b >> j) & 1);
  }
  return bits;
}

function bitsToBytes(bits) {
  const out = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < out.length; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = ((v << 1) | bits[i * 8 + j]) & 0xff;
    out[i] = v;
  }
  return out;
}

function bitsToSymbols(bits) {
  const syms = [];
  const groups = Math.ceil(bits.length / TONE_BITS);
  for (let i = 0; i < groups; i++) {
    let v = 0;
    for (let j = 0; j < TONE_BITS; j++) {
      const b = bits[i * TONE_BITS + j];
      v = (v << 1) | (b === undefined ? 0 : b);
    }
    syms.push(v);
  }
  return syms;
}

function symbolsToBits(symbols) {
  const bits = [];
  for (const s of symbols) {
    for (let j = TONE_BITS - 1; j >= 0; j--) bits.push((s >> j) & 1);
  }
  return bits;
}

// Bytes to notes, preamble first.
function encodeBytesToSymbols(bytes) {
  const data = bitsToSymbols(bytesToBits(bytes));
  return PREAMBLE.concat(data);
}

// Notes back into bytes. The preamble is dropped on the way in, not here.
function symbolsToBytes(symbols) {
  return bitsToBytes(symbolsToBits(symbols));
}

function symbolCountForBytes(byteCount) {
  return PREAMBLE.length + Math.ceil((byteCount * 8) / TONE_BITS);
}

function durationForBytes(byteCount, sampleRate) {
  const syms = symbolCountForBytes(byteCount);
  return (LEAD_SECONDS + TAIL_SECONDS + syms * SYMBOL_SECONDS) * sampleRate;
}

// Notes to raw sound. Phase is carried across from one note to the next so
// the tone does not click at the seams, and every note fades in and out.
function modulate(symbols, sampleRate) {
  const S = Math.max(1, Math.round(SYMBOL_SECONDS * sampleRate));
  const fade = Math.max(1, Math.round(FADE_SECONDS * sampleRate));
  const lead = Math.round(LEAD_SECONDS * sampleRate);
  const tail = Math.round(TAIL_SECONDS * sampleRate);
  const out = new Float32Array(lead + symbols.length * S + tail);
  let phase = 0;
  for (let s = 0; s < symbols.length; s++) {
    const f = TONE_HZ[symbols[s]];
    const start = lead + s * S;
    for (let i = 0; i < S; i++) {
      let env = 1;
      if (i < fade) env = i / fade;
      else if (i >= S - fade) env = Math.max(0, (S - i) / fade);
      out[start + i] = 0.6 * env * Math.sin(phase);
      phase += (2 * Math.PI * f) / sampleRate;
    }
  }
  return out;
}

// The Hann window gets multiplied against every sample of every goertzel run,
// so it gets built once and kept around.
const WINDOW_CACHE = new Map();
function hannWindow(length) {
  let w = WINDOW_CACHE.get(length);
  if (!w) {
    w = new Float32Array(length);
    for (let i = 0; i < length; i++)
      w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
    WINDOW_CACHE.set(length, w);
  }
  return w;
}

// How loud is one frequency inside this window. Goertzel, because it only
// cares about the single bin we ask about.
function goertzel(samples, offset, length, freq, sampleRate) {
  const omega = (2 * Math.PI * freq) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  const w = hannWindow(length);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < length; i++) {
    const x = (samples[offset + i] || 0) * w[i];
    const s0 = x + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const real = s1 - s2 * Math.cos(omega);
  const imag = s2 * Math.sin(omega);
  return Math.sqrt(real * real + imag * imag) / length;
}

function classifySymbol(samples, sampleRate, start, S, len) {
  const a = Math.round(S * 0.15);
  const width = len || Math.max(8, Math.round(S * 0.7));
  const off = start + a;
  let best = 0;
  let bestMag = -1;
  for (let t = 0; t < TONE_HZ.length; t++) {
    const m = goertzel(samples, off, width, TONE_HZ[t], sampleRate);
    if (m > bestMag) {
      bestMag = m;
      best = t;
    }
  }
  return best;
}

// Out of the twelve preamble notes, how many did we get right.
function preambleScore(samples, sampleRate, start, S, len) {
  let hits = 0;
  for (let i = 0; i < PREAMBLE.length; i++) {
    if (classifySymbol(samples, sampleRate, start + i * S, S, len) === PREAMBLE[i])
      hits++;
  }
  return hits;
}

// Audio back into notes.
//
// The loudest part of the file only tells us roughly where the notes start,
// and roughly is not good enough, so we wander around that guess until the
// preamble lines up and then walk away from it one sample at a time.
function demodulate(samples, sampleRate) {
  const S = Math.max(1, Math.round(SYMBOL_SECONDS * sampleRate));
  const frame = Math.max(16, Math.round(sampleRate * 0.002));
  let peak = 0;
  const env = [];
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    for (let j = 0; j < frame; j++) {
      const v = samples[i + j];
      sum += v * v;
    }
    const rms = Math.sqrt(sum / frame);
    env.push(rms);
    if (rms > peak) peak = rms;
  }
  if (peak <= 1e-6) throw new Error("No audio found in that file");

  const thresh = peak * 0.25;
  let firstActive = -1;
  for (let f = 0; f < env.length; f++) {
    if (env[f] > thresh) {
      firstActive = f;
      break;
    }
  }
  if (firstActive < 0) throw new Error("No tones found — is this a Chirp file?");

  // rough start: first frame with real energy
  const rough = firstActive * frame;
  const searchLen = Math.max(16, Math.round(S * 0.3));

  // walk outwards from the rough guess, first hit with a perfect preamble wins
  let best = null;
  for (let step = 0; step <= S * 2; step += 4) {
    const offsets = step === 0 ? [0] : [step, -step];
    for (const d of offsets) {
      const off = rough + d;
      if (off < 0 || off + PREAMBLE.length * S > samples.length) continue;
      const score = preambleScore(samples, sampleRate, off, S, searchLen);
      if (!best || score > best.score) best = { score, off };
      if (score === PREAMBLE.length) {
        step = S * 2 + 1;
        break;
      }
    }
  }
  if (!best) throw new Error("No tones found — is this a Chirp file?");

  // fine pass around the winner, one sample at a time
  for (let d = -3; d <= 3; d++) {
    const off = best.off + d;
    if (off < 0 || off + PREAMBLE.length * S > samples.length) continue;
    const score = preambleScore(samples, sampleRate, off, S);
    if (score > best.score) best = { score, off };
  }
  if (best.score < PREAMBLE.length)
    throw new Error("No tone pattern found — is this a Chirp file?");

  const count = Math.floor((samples.length - best.off) / S);
  const symbols = [];
  for (let k = 0; k < count; k++)
    symbols.push(classifySymbol(samples, sampleRate, best.off + k * S, S));
  return {
    symbols,
    dataSymbols: symbols.slice(PREAMBLE.length),
    offset: best.off,
    symbolSeconds: SYMBOL_SECONDS,
    sampleRate,
  };
}
