/* version v21.0 */
/* MicRec: one short spoken sentence -> mono, 16 kHz, 16-bit WAV (ArrayBuffer). Plain browser JavaScript, no dependencies.

   const rec = MicRec.start({ level: v => draw(v) });      // directly inside the click handler, nothing awaited before it
   rec.ready.then(i => say('Habla'));                      // the microphone really delivers sound; i.meter false: no meter and no self-stop
   rec.end.then(r => send(r.wav), e => show(e.code, e.detail));
   rec.stop();    // second tap: finish now         rec.cancel();  // leave the screen
   MicRec.loud(); // before the model sentence       MicRec.idle(); // when it has ended

   e.code: denied | unavailable | silent | short | cancelled
   e.detail for denied: 'user' (the question was answered No) or 'instant' (refused with no question: close the app
   fully and open it again; if that does not help, the phone's settings block the microphone) */
(root => {
  'use strict';
  const OUT = 16000;
  const fail = (code, detail) => Object.assign(new Error(code + (detail ? ' (' + detail + ')' : '')), { code, detail: detail || '' });
  const dB = v => (v > 1e-6 ? 20 * Math.log10(v) : -120);

  /* ---------- pure: when has the speaker started, when is he done ---------- */
  // Feed it the loudness of each block. The quietest moment of the last 3 s is the room; a voice is 9 dB above it.
  function makeEar(o) {
    const recent = []; let t = 0, seen = 0, top = -120, run = 0, spoken = false, last = 0, zero = 0;
    return {
      block(rms, len) {                                     // rms 0..1, len in seconds -> '' | 'done' | 'silent' | 'dead' | 'max'
        t += len; const lv = dB(rms);
        if (lv <= -119) { zero += len; run = 0; }           // digital silence: the microphone is not delivering anything
        else {
          zero = 0; seen += len; recent.push([t, lv]); while (recent[0][0] < t - 3) recent.shift();
          let low = 0; for (let i = 0; i < recent.length; i++) if (recent[i][1] < low) low = recent[i][1];
          if (lv > top) top = lv;
          const bar = Math.max(-50, low + 9, top - 26);
          if (seen > 0.3 && lv > bar) { run += len; if (run >= 0.1) { spoken = true; last = t; } } else run = 0;
        }
        if (zero >= 1.5) return 'dead';
        if (t >= o.max) return 'max';
        if (!spoken) return t >= o.lead ? 'silent' : '';
        return t - last >= o.hush ? 'done' : '';
      },
      get spoken() { return spoken; }, get time() { return t; }
    };
  }

  /* ---------- pure: where the voice is in the finished recording (20 ms frames, measured against the whole of it) ----------
     stops: how many times nothing was said for a second or more between the first voice and the last */
  function findVoice(x, rate) {
    const F = Math.max(1, Math.round(rate / 50)), n = Math.floor(x.length / F), lv = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let k = i * F, e = k + F; k < e; k++) s += x[k] * x[k]; lv[i] = dB(Math.sqrt(s / F)); }
    const L = Array.from(lv).filter(v => v > -119).sort((a, b) => a - b); if (L.length < 5) return { first: -1, last: -1, voiced: 0 };
    const at = q => L[Math.min(L.length - 1, Math.floor(q * L.length))], room = at(0.08), top = at(0.97), bar = Math.max(-54, Math.min(room + 8, top - 6), top - 30);
    let first = -1, last = -1, voiced = 0, run = 0, stops = 0;
    for (let i = 0; i < n; i++) { if (lv[i] > bar) { run++; if (run === 3) { if (first < 0) first = i - 2; else if (i - 2 - last >= 50) stops++; voiced += 3; } else if (run > 3) voiced++; if (run >= 3) last = i + 1; } else run = 0; }
    return top - room < 7 && top < -30 ? { first: -1, last: -1, voiced: 0 } : { first: first < 0 ? -1 : first * F, last: last < 0 ? -1 : last * F, voiced: voiced / 50, stops };
  }

  /* ---------- pure: any rate -> 16 kHz (windowed sinc, exact positions, so 44.1 and 24 kHz are as clean as 48) ---------- */
  function to16k(x, rate) {
    if (rate === OUT) return Float32Array.from(x);
    const gcd = (a, b) => (b ? gcd(b, a % b) : a), g = gcd(Math.round(rate), OUT), P = Math.min(512, OUT / g), step = rate / OUT;
    const c = 0.46 * Math.min(1, OUT / rate), half = Math.ceil(8 / c), W = 2 * half + 1, K = new Float32Array((P + 1) * W);
    for (let p = 0; p <= P; p++) {
      let sum = 0; const at = p * W;
      for (let k = 0; k < W; k++) { const d = k - half - p / P, a = 2 * Math.PI * c * d, u = d / (half + 1), w = Math.abs(u) < 1 ? 0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u) : 0, v = (Math.abs(a) < 1e-9 ? 1 : Math.sin(a) / a) * w; K[at + k] = v; sum += v; }
      for (let k = 0; k < W; k++) K[at + k] /= sum;
    }
    const n = Math.floor(x.length / step), y = new Float32Array(n), N = x.length;
    for (let i = 0; i < n; i++) {
      const pos = i * step, b = Math.floor(pos), at = Math.round((pos - b) * P) * W, from = b - half; let v = 0;
      const k0 = from < 0 ? -from : 0, k1 = from + W > N ? N - from : W;
      for (let k = k0; k < k1; k++) v += x[from + k] * K[at + k];
      y[i] = v;
    }
    return y;
  }

  /* ---------- pure: samples -> WAV file ---------- */
  function wav(y, rate) {
    const n = y.length, b = new ArrayBuffer(44 + n * 2), d = new DataView(b), w = (o, s) => { for (let i = 0; i < s.length; i++) d.setUint8(o + i, s.charCodeAt(i)); };
    w(0, 'RIFF'); d.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true);
    d.setUint32(24, rate, true); d.setUint32(28, rate * 2, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true); w(36, 'data'); d.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) { const v = Math.max(-1, Math.min(1, y[i])); d.setInt16(44 + i * 2, Math.round(v * 32767), true); }
    return b;
  }

  /* ---------- pure: whole recording -> { wav, said, sec, stops } or an error ---------- */
  function finish(x, rate) {
    const v = findVoice(x, rate); if (v.first < 0) throw fail('silent');
    const said = (v.last - v.first) / rate; if (v.voiced < 0.16 || said < 0.25) throw fail('short');
    const a = Math.max(0, Math.floor(v.first - 0.25 * rate)), z = Math.min(x.length, Math.ceil(v.last + 0.35 * rate)), y = to16k(x.subarray(a, z), rate);
    let top = 0; for (let i = 0; i < y.length; i++) { const m = Math.abs(y[i]); if (m > top) top = m; }
    const up = top > 0 ? Math.min(8, 0.89 / top) : 1; if (up > 1.05 || top > 1) for (let i = 0; i < y.length; i++) y[i] *= up;
    return { wav: wav(y, OUT), said: Math.round(said * 100) / 100, sec: Math.round(x.length / rate * 100) / 100, stops: v.stops };
  }

  /* ---------- the phone's sound mode (iOS 16.4 and later; elsewhere this does nothing) ---------- */
  const mode = t => { try { const s = navigator.audioSession; if (s && s.type !== t) s.type = t; } catch (e) { /* not on this phone */ } };

  /* ---------- the recorder ---------- */
  const TAP = "registerProcessor('mic-tap',class extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(2048);this.i=0}process(I){const x=I[0]&&I[0][0];if(x)for(let k=0;k<x.length;k++){this.b[this.i++]=x[k];if(this.i===2048){this.port.postMessage(this.b,[this.b.buffer]);this.b=new Float32Array(2048);this.i=0}}return true}})";
  const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(fail('unavailable', 'slow')), ms))]);
  let live = null;

  function start(opts) {
    const o = Object.assign({ lead: 7, hush: 1.6, max: 15, level: null }, opts); if (live) live.cancel();
    let stream = null, ctx = null, src = null, node = null, mr = null, chunks = [], parts = [], n = 0, rate = 48000, ear = makeEar(o), over = false, opened = false, tries = 0, timers = [], open, shut, good, bad;
    const ready = new Promise((a, b) => { open = a; shut = b; }), end = new Promise((a, b) => { good = a; bad = b; }); ready.catch(() => {}); end.catch(() => {});
    const later = (f, ms) => { const t = setTimeout(f, ms); timers.push(t); return t; };

    // everything the recording holds is let go, the microphone first: the session type may only change once no track is live
    const free = () => {
      timers.forEach(clearTimeout); timers = [];
      if (stream) stream.getTracks().forEach(t => { t.onended = t.onmute = null; try { t.stop(); } catch (e) { /* already gone */ } });
      try { if (node) { if (node.port) node.port.onmessage = null; node.onaudioprocess = null; node.disconnect(); } if (src) src.disconnect(); } catch (e) { /* already gone */ }
      try { if (ctx && ctx.state !== 'closed') { const p = ctx.close(); if (p && p.catch) p.catch(() => {}); } } catch (e) { /* already gone */ }
      stream = ctx = src = node = null;
    };
    const quit = (code, detail) => {
      if (over) return; over = true; if (mr && mr.state !== 'inactive') { try { mr.ondataavailable = mr.onstop = null; mr.stop(); } catch (e) { /* already gone */ } }
      free(); mode('playback'); document.removeEventListener('visibilitychange', hidden); if (live === me) live = null; parts = []; chunks = [];
      const e = fail(code, detail); shut(e); bad(e);
    };
    const done = async why => {
      if (over) return; if (!opened) { quit(why === 'tap' ? 'cancelled' : 'unavailable', why); return; }
      over = true; document.removeEventListener('visibilitychange', hidden); const rec = n ? null : mr;
      try {
        let x, r = rate, how = 'pcm';
        if (!rec) { if (mr && mr.state !== 'inactive') { mr.ondataavailable = mr.onstop = null; mr.stop(); } free(); x = new Float32Array(n); let at = 0; parts.forEach(p => { x.set(p, at); at += p.length; }); }
        else {                                              // second route: the browser's own recorder, turned into samples without a running context
          how = 'recorder'; await within(new Promise(ok => { rec.onstop = ok; try { rec.stop(); } catch (e) { ok(); } }), 3000).catch(() => {}); free();
          const buf = await new Blob(chunks, { type: rec.mimeType }).arrayBuffer(); if (!buf.byteLength) throw fail('unavailable', 'empty');
          const Off = root.OfflineAudioContext || root.webkitOfflineAudioContext, a = await within(new Off(1, 1, OUT).decodeAudioData(buf), 6000); x = a.getChannelData(0); r = a.sampleRate;
        }
        mode('playback'); if (live === me) live = null; good(Object.assign(finish(x, r), { why, how }));
      } catch (e) { free(); mode('playback'); if (live === me) live = null; bad(e && e.code && typeof e.code === 'string' ? e : fail('unavailable', (e && e.name) || 'decode')); }
      parts = []; chunks = [];
    };
    const hidden = () => { if (document.visibilityState !== 'hidden' || !stream) return; if (ear.spoken) done('hidden'); else quit('cancelled', 'hidden'); }; // not while the question is on screen
    const heard = meter => { if (opened || over) return; opened = true; open({ meter }); };

    const take = x => {
      if (over) return; let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i];
      const rms = Math.sqrt(s / x.length), len = x.length / rate; if (!opened && rms > 1e-6) heard(true);
      if (opened) { parts.push(x); n += x.length; }
      if (o.level && opened) { try { o.level(Math.max(0, Math.min(1, (dB(rms) + 55) / 42))); } catch (e) { /* the page's own error */ } }
      const v = ear.block(rms, len);
      if (v === 'dead') again('zeros'); else if (v) done(v === 'done' ? 'hush' : v); // 'silent' too: the whole recording decides
    };
    // no sound arrives although the microphone is open: once more from scratch, then the second route or an error
    const again = why => { if (over) return; if (ear.spoken) { done('lost'); return; } if (tries > 1) { quit('unavailable', why); return; } free(); opened = false; parts = []; n = 0; ear = makeEar(o); begin(); };

    async function graph(first) {
      const AC = root.AudioContext || root.webkitAudioContext; if (!AC) throw fail('unavailable', 'webaudio');
      const c = ctx = new AC(); rate = c.sampleRate; if (c.state !== 'running' && c.resume) { const p = c.resume(); if (p && p.catch) p.catch(() => {}); } // never awaited: it can stay pending for ever
      let made = null;
      if (first && c.audioWorklet && root.AudioWorkletNode) {
        const u = URL.createObjectURL(new Blob([TAP], { type: 'application/javascript' }));
        try { await within(c.audioWorklet.addModule(u), 1200); if (over || ctx !== c) return; made = new AudioWorkletNode(c, 'mic-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] }); made.port.onmessage = e => { if (node === made) take(e.data); }; } catch (e) { made = null; } finally { URL.revokeObjectURL(u); }
        if (over || ctx !== c) return;
      }
      if (!made) { made = c.createScriptProcessor(4096, 1, 1); made.onaudioprocess = e => { if (node === made) take(new Float32Array(e.inputBuffer.getChannelData(0))); }; }
      node = made; src = c.createMediaStreamSource(stream); src.connect(node); node.connect(c.destination); // it puts out silence; connected so that it runs
    }
    function recorder() {                                   // WebM first: the decoding faults reported on iOS 27.0 and 27.1 were with MP4
      const MR = root.MediaRecorder; if (!MR) return false; const type = ['audio/webm;codecs=opus', 'audio/mp4'].find(t => { try { return MR.isTypeSupported(t); } catch (e) { return false; } });
      try { mr = new MR(stream, type ? { mimeType: type } : undefined); mr.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); }; mr.start(); return true; } catch (e) { mr = null; return false; }
    }
    async function begin() {
      tries++; const t0 = Date.now(); let s;
      mode('play-and-record');                              // 'playback' left over from the last sentence would make the next line fail
      try { s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
      catch (e) {
        const name = (e && e.name) || '', msg = String((e && e.message) || ''), no = (name === 'NotAllowedError' || name === 'SecurityError') && !/capture\s*device/i.test(msg);
        quit(no ? 'denied' : 'unavailable', no ? (Date.now() - t0 < 200 ? 'instant' : 'user') : name || 'error'); return;
      }
      if (over) { s.getTracks().forEach(t => t.stop()); return; }
      stream = s; const tr = s.getAudioTracks()[0]; if (!tr || tr.readyState === 'ended') { again('ended'); return; }
      const lost = () => { if (stream === s) again('ended'); }; tr.onended = lost;
      tr.onmute = () => { later(() => { if (!over && stream === s && tr.muted) again('muted'); }, 700); }; // a call, Siri or the phone's own voice took it
      try { await graph(tries === 1); } catch (e) { if (over) return; }
      if (over || stream !== s) return;
      later(() => {                                         // still nothing: Web Audio is not running on this phone right now
        if (over || opened || stream !== s || ear.time > 0) return;
        if (tries < 2) { again('noblocks'); return; }
        if (recorder()) { heard(false); later(() => done('max'), o.max * 1000); } else quit('unavailable', 'noblocks');
      }, 1500);
      later(() => done('max'), (o.max + 4) * 1000);
    }
    const me = { ready, end, stop: () => { done('tap'); }, cancel: () => { quit('cancelled'); } }; live = me;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { quit('unavailable', 'unsupported'); return me; }
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (e) { /* no voice on this phone */ }
    document.addEventListener('visibilitychange', hidden);
    begin();                                                // runs up to getUserMedia at once, still inside the tap
    return me;
  }

  root.MicRec = { start, loud: () => { if (!live) mode('playback'); }, idle: () => { if (!live) mode('auto'); }, get busy() { return !!live; }, _: { makeEar, findVoice, to16k, wav, finish } };
})(typeof window !== 'undefined' ? window : globalThis);
