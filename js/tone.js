//tone.js
// bytes in, a wav out, and the same trip backwards


const TONE_HZ = [440.0, 587.33, 783.99, 1046.5, 1318.51, 1567.98, 2093.0, 2637.02];
const TONE_BITS = 3;
const SYMBOL_SECONDS = 0.015;
const FADE_SECONDS = 0.0015;
const LEAD_SECONDS = 0.03;
const TAIL_SECONDS = 0.05;
const PREAMBLE = [1, 4, 7, 2, 5, 0, 3, 6, 1, 4, 7, 2];


function bytesToBits(bytes){
    const bits = new Array(bytes.length * 8);
    let n = 0;
    for (const b of bytes){
        for (let j = 7; j >= 0; j--){
            bits[n] = (b >> j) & 1;
            n++;
        }
    }
    return bits;
}

function bitsToBytes(bits){
    const out = new Uint8Array(Math.floor(bits.length / 8));
    for (let i = 0; i < out.length; i++){
        let v = 0;
        for (let j = i * 8; j < i * 8 + 8; j++) v = v * 2 + bits[j];
        out[i] = v;
    }
    return out;
}


// three bits make one note, and a tail too short to be three bits gets zero
// padded, which is why the byte count has to line up later on
function bitsToSymbols(bits){
    const padded = bits.slice();
    while (padded.length % TONE_BITS) padded.push(0);

    const symbols = [];
    for (let i = 0; i < padded.length; i += TONE_BITS){
        let v = 0;
        for (let j = 0; j < TONE_BITS; j++) v = v * 2 + padded[i + j];
        symbols.push(v);
    }
    return symbols;
}

function symbolsToBits(symbols){
    const bits = [];
    for (const s of symbols){
        for (let mask = 1 << (TONE_BITS - 1); mask > 0; mask >>= 1)
            bits.push(s & mask ? 1 : 0);
    }
    return bits;
}


function encodeBytesToSymbols(bytes){
    return PREAMBLE.concat(bitsToSymbols(bytesToBits(bytes)));
}

function symbolsToBytes(symbols){
    return bitsToBytes(symbolsToBits(symbols));
}

function symbolCountForBytes(byteCount){
    return PREAMBLE.length + Math.ceil((byteCount * 8) / TONE_BITS);
}

function durationForBytes(byteCount, sampleRate){
    return (LEAD_SECONDS + TAIL_SECONDS + symbolCountForBytes(byteCount) * SYMBOL_SECONDS) * sampleRate;
}


// the actual sound. phase carries over from note to note so the seams dont
// click, and each note fades in and out on its own
function modulate(symbols, sampleRate){
    const S = Math.max(1, Math.round(SYMBOL_SECONDS * sampleRate));
    const fade = Math.max(1, Math.round(FADE_SECONDS * sampleRate));
    const lead = Math.round(LEAD_SECONDS * sampleRate);
    const tail = Math.round(TAIL_SECONDS * sampleRate);
    const out = new Float32Array(lead + symbols.length * S + tail);

    let phase = 0;
    for (let k = 0; k < symbols.length; k++){
        const hz = TONE_HZ[symbols[k]];
        const start = lead + k * S;
        for (let i = 0; i < S; i++){
            let env = 1;
            if (i < fade) env = i / fade;
            else if (i > S - fade) env = (S - i) / fade;
            out[start + i] = 0.6 * env * Math.sin(phase);
            phase += (2 * Math.PI * hz) / sampleRate;
        }
    }
    return out;
}


// the window is the same every time for a given length, so build it once
const WINDOW_CACHE = [];
function hannWindow(length){
    if (WINDOW_CACHE[length]) return WINDOW_CACHE[length];
    const w = new Float32Array(length);
    for (let i = 0; i < length; i++)
        w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (length - 1));
    WINDOW_CACHE[length] = w;
    return w;
}

// how loud is one freq in this window. goertzel, because we only ever ask
// about a single bin
function goertzel(samples, offset, length, freq, sampleRate){
    const omega = (2 * Math.PI * freq) / sampleRate;
    const coeff = 2 * Math.cos(omega);
    const w = hannWindow(length);

    let prev = 0;
    let prev2 = 0;
    for (let i = 0; i < length; i++){
        const cur = (samples[offset + i] || 0) * w[i] + coeff * prev - prev2;
        prev2 = prev;
        prev = cur;
    }
    const real = prev - prev2 * Math.cos(omega);
    const imag = prev2 * Math.sin(omega);
    return Math.sqrt(real * real + imag * imag) / length;
}

// which of the eight notes wins in this slice
function classifySymbol(samples, sampleRate, start, S, len){
    const width = len || Math.max(8, Math.round(S * 0.7));
    const off = start + Math.round(S * 0.15);

    let best = 0;
    let bestMag = -1;
    for (let t = 0; t < TONE_HZ.length; t++){
        const mag = goertzel(samples, off, width, TONE_HZ[t], sampleRate);
        if (mag > bestMag){
            bestMag = mag;
            best = t;
        }
    }
    return best;
}

// of the twelve preamble notes, how many did we get right
function preambleScore(samples, sampleRate, start, S, len){
    let hits = 0;
    for (let i = 0; i < PREAMBLE.length; i++){
        if (classifySymbol(samples, sampleRate, start + i * S, S, len) === PREAMBLE[i])
            hits++;
    }
    return hits;
}


// audio back into notes.
//
// the loudest part of the file only says roughly where the notes start, and
// roughly is not good enough, so we hunt around that guess until the preamble
// lines up, then walk in one sample at a time.
function demodulate(samples, sampleRate){
    const S = Math.max(1, Math.round(SYMBOL_SECONDS * sampleRate));
    const frame = Math.max(16, Math.round(sampleRate * 0.002));

    // rms in little frames, to find where the sound actually starts
    const env = [];
    let peak = 0;
    for (let i = 0; i + frame <= samples.length; i += frame){
        let sum = 0;
        for (let j = 0; j < frame; j++) sum += samples[i + j] * samples[i + j];
        const rms = Math.sqrt(sum / frame);
        env.push(rms);
        if (rms > peak) peak = rms;
    }
    if (peak <= 1e-6) throw new Error("No audio found in that file");

    let first = -1;
    for (let f = 0; f < env.length; f++){
        if (env[f] > peak * 0.25){
            first = f;
            break;
        }
    }
    if (first < 0) throw new Error("No tones found — is this a Chirp file?");

    const rough = first * frame;
    const searchLen = Math.max(16, Math.round(S * 0.3));

    // walk outwards from the guess, a perfect preamble wins right away
    let best = null;
    hunt:
    for (let d = 0; d <= S * 2; d += 4){
        for (const off of d ? [rough + d, rough - d] : [rough]){
            if (off < 0 || off + PREAMBLE.length * S > samples.length) continue;
            const score = preambleScore(samples, sampleRate, off, S, searchLen);
            if (!best || score > best.score) best = { score, off };
            if (score === PREAMBLE.length) break hunt;
        }
    }
    if (!best) throw new Error("No tones found — is this a Chirp file?");

    // then the fine pass, one sample at a time around the winner
    for (let d = -3; d <= 3; d++){
        const off = best.off + d;
        if (off < 0 || off + PREAMBLE.length * S > samples.length) continue;
        const score = preambleScore(samples, sampleRate, off, S);
        if (score > best.score) best = { score, off };
    }
    if (best.score < PREAMBLE.length)
        throw new Error("No tone pattern found — is this a Chirp file?");

    const symbols = [];
    const count = Math.floor((samples.length - best.off) / S);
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
