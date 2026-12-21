//wav.js


// 44 byte header, then the samples as little endian 16 bit
function writeWav(samples, sampleRate){
    const dataSize = samples.length * 2;
    const buf = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buf);
    const tag = (off, s) => {
        for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    };

    tag(0, "RIFF");
    view.setUint32(4, 36 + dataSize, true);
    tag(8, "WAVE");
    tag(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // pcm
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // byte rate
    view.setUint16(32, 2, true); // block align
    view.setUint16(34, 16, true); // bits per sample
    tag(36, "data");
    view.setUint32(40, dataSize, true);


    let off = 44;
    for (const sample of samples){
        const s = sample < -1 ? -1 : sample > 1 ? 1 : sample;
        view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        off += 2;
    }
    return new Uint8Array(buf);
}


function parseWav(bytes){
    if (bytes.length < 44) throw new Error("Not a WAV file (too small)");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (off) =>
        String.fromCharCode(
            view.getUint8(off),
            view.getUint8(off + 1),
            view.getUint8(off + 2),
            view.getUint8(off + 3)
        );
    if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a WAV file");

    // walk the chunks, we only care about fmt and data
    let fmt = null;
    let dataOff = -1;
    let dataLen = 0;
    let off = 12;
    while (off + 8 <= bytes.length){
        const id = tag(off);
        const size = view.getUint32(off + 4, true);
        if (id === "fmt "){
            fmt = {
                format: view.getUint16(off + 8, true),
                channels: view.getUint16(off + 10, true),
                sampleRate: view.getUint32(off + 12, true),
                bits: view.getUint16(off + 22, true),
            };
        } else if (id === "data"){
            dataOff = off + 8;
            dataLen = Math.min(size, bytes.length - dataOff);
        }
        off += 8 + size + (size % 2);
    }
    if (!fmt) throw new Error("WAV file has no fmt chunk");
    if (dataOff < 0) throw new Error("WAV file has no data chunk");
    if (fmt.format !== 1 && fmt.format !== 3 && fmt.format !== 0xfffe)
        throw new Error("Unsupported WAV encoding (need PCM)");

    // only the first channel is read, that is all chirp ever writes
    const channels = Math.max(1, fmt.channels);
    const bytesPerSample = fmt.bits / 8;
    const frames = Math.floor(dataLen / (bytesPerSample * channels));
    const out = new Float32Array(frames);

    const readSample = (base) => {
        if (fmt.bits === 16) return view.getInt16(base, true) / 32768;
        if (fmt.bits === 8) return (view.getUint8(base) - 128) / 128;
        if (fmt.bits === 24){
            let val = view.getUint8(base) | (view.getUint8(base + 1) << 8) | (view.getUint8(base + 2) << 16);
            if (val & 0x800000) val -= 0x1000000;
            return val / 8388608;
        }
        if (fmt.bits === 32) return view.getFloat32(base, true);
        return 0;
    };

    for (let i = 0; i < frames; i++)
        out[i] = readSample(dataOff + i * bytesPerSample * channels);
    return { samples: out, sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits };
}
