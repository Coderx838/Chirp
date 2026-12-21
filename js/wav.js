//wav.js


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


    for (let i = 0, off = 44; i < samples.length; i++, off += 2){
        let s = samples[i];
        s = s < -1 ? -1 : s > 1 ? 1 : s;
        view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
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

    let fmt = null;
    let dataOff = -1;
    let dataLen = 0;
    let off = 12;
    while (off + 8 <= bytes.length){
        const id = tag(off);
        const size = view.getUint32(off + 4, true);
        const body = off + 8;
        if (id === "fmt "){
            fmt = {
                format: view.getUint16(body, true),
                channels: view.getUint16(body + 2, true),
                sampleRate: view.getUint32(body + 4, true),
                bits: view.getUint16(body + 14, true),
            };
        } else if (id === "data"){
            dataOff = body;
            dataLen = Math.min(size, bytes.length - body);
        }
        off = body + size + (size % 2);
    }
    if (!fmt) throw new Error("WAV file has no fmt chunk");
    if (dataOff < 0) throw new Error("WAV file has no data chunk");
    if (fmt.format !== 1 && fmt.format !== 3 && fmt.format !== 0xfffe)
        throw new Error("Unsupported WAV encoding (need PCM)");

    const channels = Math.max(1, fmt.channels);
    const bytesPerSample = fmt.bits / 8;
    const frames = Math.floor(dataLen / (bytesPerSample * channels));
    const out = new Float32Array(frames);
    for (let i = 0; i < frames; i++){
        const base = dataOff + i * bytesPerSample * channels;
        let v = 0;
        if (fmt.bits === 16) v = view.getInt16(base, true) / 32768;
        else if (fmt.bits === 8) v = (view.getUint8(base) - 128) / 128;
        else if (fmt.bits === 24){
            const b0 = view.getUint8(base);
            const b1 = view.getUint8(base + 1);
            const b2 = view.getUint8(base + 2);
            let val = (b2 << 16) | (b1 << 8) | b0;
            if (val & 0x800000) val -= 0x1000000;
            v = val / 8388608;
        } else if (fmt.bits === 32) v = view.getFloat32(base, true);
        out[i] = v;
    }
    return { samples: out, sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits };
}
