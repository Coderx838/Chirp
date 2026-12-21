//app.js


const $ = (s) => document.querySelector(s);
const SAMPLE_RATE = 44100;

async function sha256(bytes){
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const buf = await crypto.subtle.digest("SHA-256", view);
    return new Uint8Array(buf);
}

function hex(u8){
    return Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
}


async function tryGzip(bytes){
    if (typeof CompressionStream === "undefined") return null;
    try {
        const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e){
        return null;
    }
}

async function tryGunzip(bytes){
    if (typeof DecompressionStream === "undefined") return null;
    try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (e){
        return null;
    }
}


function esc(s){
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
}

function humanTime(sec){
    const m = Math.floor(sec / 60);
    return m ? m + "m " + (sec - m * 60).toFixed(1) + "s" : sec.toFixed(1) + "s";
}

// the hash we store is the hash of the original file, before gzip
async function unpackFile(data, hash8){
    let original = new Uint8Array(data);
    const raw = await sha256(original);
    if (hex(raw.slice(0, 8)) !== hex(hash8)){
        const maybe = await tryGunzip(original);
        if (maybe) original = maybe;
    }
    const hash = await sha256(original);
    return { original, hash, match: hex(hash.slice(0, 8)) === hex(hash8) };
}


let wavUrl = null;

function drawWave(samples){
    const canvas = $("#wave-canvas");
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // a short slice, sample by sample, or the notes blur into one block
    const step = 2;
    const last = Math.min(samples.length, w * step);
    ctx.strokeStyle = "#33567d";
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x < w; x++){
        const i = x * step;
        if (i >= last) break;
        const y = h / 2 - (samples[i] || 0) * (h / 2 - 6);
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


async function doEncode(file){
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = await sha256(bytes);
    const compressed = await tryGzip(bytes);
    const payload = compressed && compressed.length < bytes.length ? compressed : bytes;

    const header = packHeader(file.name, payload.length, hash.slice(0, 8));
    const total = new Uint8Array(header.length + payload.length);
    total.set(header);
    total.set(payload, header.length);

    const symbols = encodeBytesToSymbols(total);
    const samples = modulate(symbols, SAMPLE_RATE);
    const wav = writeWav(samples, SAMPLE_RATE);

    if (wavUrl) URL.revokeObjectURL(wavUrl);
    wavUrl = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));

    showEncodeResult(file.name, bytes.length, wav.length, symbols.length, hash);
    drawWave(samples);
    $("#wave-wrap").classList.remove("hidden");
    const player = $("#player");
    player.src = wavUrl;
    player.classList.remove("hidden");
}

function showEncodeResult(name, size, wavSize, notes, hash){
    const el = $("#encode-result");
    el.classList.remove("hidden");
    el.innerHTML = `
    <div class="stat-row"><span class="label">file</span><span class="value">${esc(name)}</span></div>
    <div class="stat-row"><span class="label">size</span><span class="value">${size} bytes</span></div>
    <div class="stat-row"><span class="label">audio</span><span class="value">${humanTime(wavSize / 2 / SAMPLE_RATE)} of chirps</span></div>
    <div class="stat-row"><span class="label">notes</span><span class="value">${notes} tones</span></div>
    <div class="stat-row"><span class="label">sha-256</span><span class="value mono">${hex(hash).slice(0, 32)}...</span></div>
    <div class="actions"><button type="button" class="btn" id="dl-wav">download the wav</button></div>`;
    $("#dl-wav").onclick = () => {
        const a = document.createElement("a");
        a.href = wavUrl;
        a.download = name + ".wav";
        a.click();
    };
}


async function doDecode(wavBytes){
    const parsed = parseWav(wavBytes);
    const out = demodulate(parsed.samples, parsed.sampleRate);
    const bytes = symbolsToBytes(out.dataSymbols);
    const header = unpackHeader(bytes);
    const { original, hash, match } = await unpackFile(header.data, header.hash8);
    showDecodeResult(header.name, original.length, hash, match, original);
}

function showDecodeResult(name, size, hash, match, data){
    const el = $("#decode-result");
    el.classList.remove("hidden");
    const status = match
        ? '<span class="ok">hash verified, nothing lost</span>'
        : '<span class="bad">hash mismatch, something got mangled</span>';
    el.innerHTML = `
    <div class="stat-row"><span class="label">file</span><span class="value">${esc(name)}</span></div>
    <div class="stat-row"><span class="label">size</span><span class="value">${size} bytes</span></div>
    <div class="stat-row"><span class="label">sha-256</span><span class="value mono">${hex(hash).slice(0, 32)}...</span></div>
    <div class="stat-row"><span class="label">status</span><span class="value">${status}</span></div>
    <div class="actions"><button type="button" class="btn" id="dl-file">download the file</button></div>`;
    $("#dl-file").onclick = () => {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([data]));
        a.download = name;
        a.click();
    };
}


function wireDrop(zoneSel, inputSel, handler){
    const zone = $(zoneSel);
    const input = $(inputSel);
    const open = () => input.click();

    zone.addEventListener("click", open);
    zone.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " "){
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
    } catch (err){
        alert("Could not encode that file: " + err.message);
    }
});

wireDrop("#decode-drop", "#decode-input", async (file) => {
    try {
        await doDecode(new Uint8Array(await file.arrayBuffer()));
    } catch (err){
        alert("Could not decode that file: " + err.message);
    }
});


// the microphone one. play the wav out loud, record the room, decode it.
// works in a quiet room, a laptop fan is not a quiet room.
let recorder = null;
let chunks = [];

$("#mic-btn").onclick = async () => {
    const status = $("#mic-status");
    const button = $("#mic-btn");

    if (recorder && recorder.state === "recording"){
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
                const header = unpackHeader(symbolsToBytes(out.dataSymbols));
                const { original, hash, match } = await unpackFile(header.data, header.hash8);
                showDecodeResult(header.name, original.length, hash, match, original);
                status.textContent = "done";
            } catch (err){
                status.textContent = "";
                alert("Could not decode that recording: " + err.message);
            }
        };

        recorder.start();
        button.classList.add("rec");
        button.textContent = "stop recording";
        status.textContent = "recording... play the wav out loud near the mic";
    } catch (err){
        status.textContent = "";
        alert("Microphone problem: " + err.message);
    }
};


$("#sample-btn").onclick = async () => {
    const text = "Hello from Chirp!\nThis file is riding around inside a short organ solo.\n";
    const file = new File([text], "hello.txt", { type: "text/plain" });
    try {
        await doEncode(file);
    } catch (err){
        alert(err.message);
    }
};
