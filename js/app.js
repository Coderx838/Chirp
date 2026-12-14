// The bits and the bleeps live in tone.js and wav.js. This file is just the
// part that talks to the browser.

const $ = (s) => document.querySelector(s);
const SAMPLE_RATE = 44100;

// ---------- hashing ----------

async function sha256(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const buf = await crypto.subtle.digest("SHA-256", view);
  return new Uint8Array(buf);
}

function hex(u8) {
  return Array.from(u8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ---------- gzip, if the browser has it ----------
// Text compresses, so it is worth a try. JPEGs and music do not, and we fall
// back to storing them raw.

async function tryGzip(bytes) {
  if (typeof CompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes])
      .stream()
      .pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function tryGunzip(bytes) {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes])
      .stream()
      .pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

// ---------- odds and ends ----------

function esc(s) {
  const d = document.createElement("div");
  d.textContent = s;
  return d.innerHTML;
}

function humanTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return m > 0 ? m + "m " + s.toFixed(1) + "s" : s.toFixed(1) + "s";
}

let state = { url: null };

// ---------- the waveform drawing ----------

function drawWave(samples) {
  const canvas = $("#wave-canvas");
  const ctx = canvas.getContext("2d");
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // A short slice, drawn sample by sample, so you can actually see the notes
  // rather than one solid bar of loudness.
  const step = 2;
  const span = Math.min(samples.length, w * step);

  ctx.strokeStyle = "#33567d";
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const i = x * step;
    if (i >= span) break;
    const v = samples[i] || 0;
    const y = h / 2 - v * (h / 2 - 6);
    if (x === 0) ctx.moveTo(x + 0.5, y);
    else ctx.lineTo(x + 0.5, y);
  }
  ctx.stroke();

  ctx.strokeStyle = "rgba(64, 58, 46, 0.16)";
  ctx.beginPath();
  ctx.moveTo(0, h / 2 + 0.5);
  ctx.lineTo(w, h / 2 + 0.5);
  ctx.stroke();
}

// ---------- encoding ----------

async function doEncode(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const origHash = await sha256(bytes);
  const hash8 = origHash.slice(0, 8);

  const compressed = await tryGzip(bytes);
  const payload = compressed && compressed.length < bytes.length ? compressed : bytes;

  const header = packHeader(file.name, payload.length, hash8);
  const total = new Uint8Array(header.length + payload.length);
  total.set(header);
  total.set(payload, header.length);

  const symbols = encodeBytesToSymbols(total);
  const samples = modulate(symbols, SAMPLE_RATE);
  const wav = writeWav(samples, SAMPLE_RATE);

  if (state.url) URL.revokeObjectURL(state.url);
  state.url = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));

  showEncodeResult(file.name, bytes.length, wav.length, symbols.length, origHash);
  drawWave(samples);
  $("#wave-wrap").classList.remove("hidden");

  const player = $("#player");
  player.src = state.url;
  player.classList.remove("hidden");
}

function showEncodeResult(name, size, wavSize, numTones, hash) {
  const el = $("#encode-result");
  el.classList.remove("hidden");
  el.innerHTML =
    '<div class="stat-row"><span class="label">file</span><span class="value">' + esc(name) + "</span></div>" +
    '<div class="stat-row"><span class="label">size</span><span class="value">' + size + " bytes</span></div>" +
    '<div class="stat-row"><span class="label">audio</span><span class="value">' + humanTime(wavSize / 2 / SAMPLE_RATE) + " of chirps</span></div>" +
    '<div class="stat-row"><span class="label">notes</span><span class="value">' + numTones + " tones</span></div>" +
    '<div class="stat-row"><span class="label">sha-256</span><span class="value mono">' + hex(hash).slice(0, 32) + "...</span></div>" +
    '<div class="actions"><button type="button" class="btn" id="dl-wav">download the wav</button></div>';
  $("#dl-wav").onclick = () => {
    const a = document.createElement("a");
    a.href = state.url;
    a.download = name + ".wav";
    a.click();
  };
}

// ---------- decoding ----------

async function doDecode(wavBytes) {
  const parsed = parseWav(wavBytes);
  const out = demodulate(parsed.samples, parsed.sampleRate);
  const bytes = symbolsToBytes(out.dataSymbols);
  const header = unpackHeader(bytes);

  // The hash tells us which way round it went: if the payload does not hash
  // to what we stored, it was gzipped on the way in and needs unzipping.
  let original = new Uint8Array(header.data);
  const rawHash = await sha256(original);
  if (hex(rawHash.slice(0, 8)) !== hex(header.hash8)) {
    const maybe = await tryGunzip(original);
    if (maybe) original = maybe;
  }
  const origHash = await sha256(original);
  const match = hex(origHash.slice(0, 8)) === hex(header.hash8);
  showDecodeResult(header.name, original.length, origHash, match, original);
}

function showDecodeResult(name, size, hash, match, data) {
  const el = $("#decode-result");
  el.classList.remove("hidden");
  const status = match
    ? '<span class="ok">hash verified, nothing lost</span>'
    : '<span class="bad">hash mismatch, something got mangled</span>';
  el.innerHTML =
    '<div class="stat-row"><span class="label">file</span><span class="value">' + esc(name) + "</span></div>" +
    '<div class="stat-row"><span class="label">size</span><span class="value">' + size + " bytes</span></div>" +
    '<div class="stat-row"><span class="label">sha-256</span><span class="value mono">' + hex(hash).slice(0, 32) + "...</span></div>" +
    '<div class="stat-row"><span class="label">status</span><span class="value">' + status + "</span></div>" +
    '<div class="actions"><button type="button" class="btn" id="dl-file">download the file</button></div>';
  $("#dl-file").onclick = () => {
    const blob = new Blob([data]);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
  };
}

// ---------- the little row of notes ----------

function drawNoteStrip() {
  const el = document.querySelector("#note-strip");
  if (!el) return;
  const names = ["A4", "D5", "G5", "C6", "E6", "G6", "C7", "E7"];
  el.innerHTML = names.map((n) => "<span>" + n + "</span>").join("");
}

// ---------- drag and drop ----------

function wireDrop(zoneSel, inputSel, handler) {
  const zone = $(zoneSel);
  const input = $(inputSel);

  const open = () => input.click();
  zone.addEventListener("click", open);
  zone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      open();
    }
  });

  input.addEventListener("change", () => {
    if (input.files[0]) handler(input.files[0]);
    input.value = "";
  });

  zone.addEventListener("dragover", (e) => {
    e.preventDefault();
    zone.classList.add("drag");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag"));
  zone.addEventListener("drop", (e) => {
    e.preventDefault();
    zone.classList.remove("drag");
    if (e.dataTransfer.files[0]) handler(e.dataTransfer.files[0]);
  });
}

wireDrop("#encode-drop", "#encode-input", async (file) => {
  try {
    await doEncode(file);
  } catch (err) {
    alert("Could not encode that file: " + err.message);
  }
});

wireDrop("#decode-drop", "#decode-input", async (file) => {
  try {
    await doDecode(new Uint8Array(await file.arrayBuffer()));
  } catch (err) {
    alert("Could not decode that file: " + err.message);
  }
});

// ---------- the microphone, for the brave ----------
// Play the wav out loud, record the room, decode the recording. Works in a
// quiet room. Your laptop fan is not a quiet room.

let recorder = null;
let chunks = [];

$("#mic-btn").onclick = async () => {
  const status = $("#mic-status");
  const button = $("#mic-btn");

  if (recorder && recorder.state === "recording") {
    recorder.stop();
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(stream);
    chunks = [];

    recorder.ondataavailable = (e) => chunks.push(e.data);

    recorder.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      button.classList.remove("rec");
      button.textContent = "record it from the microphone";
      status.textContent = "decoding the recording...";
      try {
        const blob = new Blob(chunks, { type: recorder.mimeType });
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        const buffer = await ctx.decodeAudioData(await blob.arrayBuffer());
        const out = demodulate(buffer.getChannelData(0), buffer.sampleRate);
        const bytes = symbolsToBytes(out.dataSymbols);
        const header = unpackHeader(bytes);
        let original = new Uint8Array(header.data);
        const rawHash = await sha256(original);
        if (hex(rawHash.slice(0, 8)) !== hex(header.hash8)) {
          const maybe = await tryGunzip(original);
          if (maybe) original = maybe;
        }
        const origHash = await sha256(original);
        const match = hex(origHash.slice(0, 8)) === hex(header.hash8);
        showDecodeResult(header.name, original.length, origHash, match, original);
        status.textContent = "done";
      } catch (err) {
        status.textContent = "";
        alert("Could not decode that recording: " + err.message);
      }
    };

    recorder.start();
    button.classList.add("rec");
    button.textContent = "stop recording";
    status.textContent = "recording... play the wav out loud near the mic";
  } catch (err) {
    status.textContent = "";
    alert("Microphone problem: " + err.message);
  }
};

// ---------- the sample file ----------

$("#sample-btn").onclick = async () => {
  const text = "Hello from Chirp!\nThis file is riding around inside a short organ solo.\n";
  const file = new File([text], "hello.txt", { type: "text/plain" });
  try {
    await doEncode(file);
  } catch (err) {
    alert(err.message);
  }
};

drawNoteStrip();
