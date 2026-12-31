/* version v24.0 */
/* Platform layer for the standalone app.
   Inside Claude the trainer got its database, dictation, voice and Claude calls from the artifact
   runtime through window.claude.use(name). This file provides the same capabilities for a phone
   browser, so the trainer code in index.html runs unchanged:

     db         the trainer's documents, kept in your own backend (config.js) behind a passphrase,
                with a copy on the device so it opens and saves with no signal
     ear        a recording of what you say, written down word for word by the backend's tutor function (Gemini)
     dictation  the same ear behind the interface the trainer knows, or the browser's speech recognition where that is all there is
     tts        natural Spanish voices (Gemini) through the backend's voz function, kept on the phone
                once heard; the trainer falls back to the phone's own voice when they are not set up
     sample     corrections and screenshot import, through the tutor function (or Claude, when the server has a key for it)
*/
(() => {
  const CFG = window.MK_CONFIG || {};
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  const ls = { get: (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } } };

  /* ---------- backend ---------- */
  const TOKEN = 'mk-es-token', CACHE = 'mk-es-remote-v1', OUTBOX = 'mk-es-outbox-v1';
  let token = ls.get(TOKEN, '');
  async function call(action, body, anon) {
    let r; const used = token;
    try {
      r = await fetch(CFG.api, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, anon ? {} : { authorization: 'Bearer ' + token }), body: JSON.stringify(Object.assign({ action }, body || {})) });
    } catch (e) { throw fail('offline'); }
    let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
    if (r.status === 401 && !anon && used === token) { token = ''; ls.set(TOKEN, ''); gate(); } // a late no to an old session does not close the new one
    if (!r.ok) throw Object.assign(fail((j && j.error) || 'http'), { status: r.status });
    return j;
  }

  /* ---------- sign-in: one passphrase, set the first time the app is opened ---------- */
  let enter, signedIn = new Promise(res => { enter = res; });
  if (token) enter();
  let gateEl = null;
  function gate() {
    if (gateEl || !CFG.api) return;
    const el = gateEl = document.createElement('div');
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'gate-h');
    el.style.cssText = 'position:fixed;inset:0;z-index:50;display:grid;place-items:center;padding:24px;background:var(--bg);overflow:auto';
    const draw = (mode, err, busy) => {
      const create = mode === 'create';
      el.innerHTML = '<form class="card" style="width:100%;max-width:400px;display:flex;flex-direction:column;gap:14px" autocomplete="on">' +
        '<p class="eyebrow">Entrenador de español</p>' +
        '<h1 id="gate-h" style="font-size:24px">' + (mode === 'wait' ? 'Un momento…' : create ? 'Crea tu clave' : 'Escribe tu clave') + '</h1>' +
        (mode === 'wait' ? '' :
          '<p class="hint">' + (create ? 'Protege tus clases y tu progreso. La usarás una vez en cada dispositivo. Mínimo 10 caracteres.' : 'La clave que creaste la primera vez.') + '</p>' +
          '<input type="text" name="username" value="entrenador" autocomplete="username" hidden>' +
          '<div class="field"><label for="gate-p">Clave</label><input class="inp" id="gate-p" name="password" type="password" required minlength="' + (create ? 10 : 1) + '" autocomplete="' + (create ? 'new-password' : 'current-password') + '"></div>' +
          (create ? '<div class="field"><label for="gate-q">Repite la clave</label><input class="inp" id="gate-q" type="password" required autocomplete="new-password"></div>' : '') +
          (err ? '<p class="note" role="alert">' + err + '</p>' : '') +
          '<button class="btn" type="submit"' + (busy ? ' disabled' : '') + '>' + (busy ? 'Entrando…' : create ? 'Guardar y entrar' : 'Entrar') + '</button>') +
        (mode === 'wait' && err ? '<p class="note" role="alert">' + err + '</p><button class="btn" type="submit">Reintentar</button>' : '') +
        '</form>';
      const f = el.querySelector('form'), p = el.querySelector('#gate-p'), q = el.querySelector('#gate-q');
      if (p && !busy) p.focus();
      f.onsubmit = async ev => {
        ev.preventDefault();
        if (mode === 'wait') { check(); return; }
        const pass = p.value, again = q ? q.value : '';
        if (create && pass.length < 10) { draw(mode, 'La clave necesita al menos 10 caracteres.'); return; }
        if (create && pass !== again) { draw(mode, 'Las dos claves no coinciden.'); return; }
        draw(mode, '', true);
        try {
          const r = await call(create ? 'claim' : 'login', { pass }, true);
          token = r.token; ls.set(TOKEN, token); el.remove(); gateEl = null; enter();
        } catch (e) {
          if (e.code === 'claimed') draw('login', 'Ya hay una clave creada. Escríbela.');
          else if (e.code === 'unclaimed') draw('create', '');
          else draw(mode, e.code === 'wrong' ? 'Esa no es la clave.' : e.code === 'locked' ? 'Demasiados intentos. Espera 15 minutos.' : e.code === 'offline' ? 'Sin conexión. Inténtalo otra vez.' : 'No se pudo entrar. Inténtalo otra vez.');
        }
      };
    };
    const check = async () => {
      draw('wait', '');
      try { const s = await call('status', null, true); draw(s.claimed ? 'login' : 'create', ''); }
      catch (e) { draw('wait', 'Sin conexión. Hace falta para entrar la primera vez.'); }
    };
    const mount = () => { document.body.appendChild(el); check(); };
    if (document.body) mount(); else addEventListener('DOMContentLoaded', mount);
  }
  if (!token) gate();

  /* ---------- db: backend documents, cached on the device, writes queued until they arrive ---------- */
  let cache = ls.get(CACHE, null), outbox = ls.get(OUTBOX, {}), lastPull = 0, pulling = null, flushT = 0, flushing = false;
  const clone = v => JSON.parse(JSON.stringify(v));
  // progress (state) is merged, not replaced: once the server's copy has arrived it is what gets read, also while an older one of this phone still waits to be sent
  const read = (col, id) => { const k = col + '/' + id; if (k in outbox && (col !== 'state' || !lastPull)) return outbox[k]; return cache && cache[col] ? cache[col][id] : undefined; };
  const ids = col => { const s = new Set(Object.keys((cache && cache[col]) || {})); for (const k in outbox) { if (k.startsWith(col + '/')) s.add(k.slice(col.length + 1)); } return Array.from(s); };
  function pull() {
    if (pulling) return pulling;
    pulling = call('pull').then(r => {
      const c = {}; for (const d of r.docs || []) (c[d.col] = c[d.col] || {})[d.id] = d.data;
      cache = c; ls.set(CACHE, cache); lastPull = Date.now(); later(4000); try { dispatchEvent(new Event('mk-pulled')); } catch (e) { /* very old browsers */ } // the trainer merges it, also when it comes late
    }).finally(() => { pulling = null; });
    return pulling;
  }
  // before a read: bring the device up to date, but never keep the trainer waiting on a bad connection
  async function fresh() {
    await signedIn;
    if (navigator.onLine === false || Date.now() - lastPull < 30000) return;
    const p = pull().catch(() => {});
    await Promise.race([p, new Promise(r => setTimeout(r, cache ? 3000 : 12000))]);
    if (!cache) throw fail('offline'); // nothing has ever arrived on this phone: that is not an empty account
  }
  async function flush() {
    if (flushing || !token || !lastPull) return; const keys = Object.keys(outbox); // nothing is sent before the server's copy has been seen: a new phone would write its empty progress over the real one
     if (!keys.length) return;
    flushing = true;
    const sent = keys.map(k => ({ k, v: outbox[k] }));
    try {
      await call('push', { docs: sent.map(x => { const i = x.k.indexOf('/'); return { col: x.k.slice(0, i), id: x.k.slice(i + 1), data: x.v }; }) });
      for (const x of sent) {
        const i = x.k.indexOf('/'), col = x.k.slice(0, i); cache = cache || {}; (cache[col] = cache[col] || {})[x.k.slice(i + 1)] = x.v;
        if (outbox[x.k] === x.v) delete outbox[x.k];
      }
      ls.set(CACHE, cache); ls.set(OUTBOX, outbox);
    } catch (e) { /* stays queued; retried when the phone is back online or the app is reopened */ }
    flushing = false;
    if (Object.keys(outbox).length && navigator.onLine !== false) later(15000);
  }
  const later = ms => { clearTimeout(flushT); flushT = setTimeout(flush, ms); };
  const write = (col, id, v) => { outbox[col + '/' + id] = v; ls.set(OUTBOX, outbox); later(800); };
  addEventListener('online', () => { pull().catch(() => {}); later(200); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); else later(200); });
  signedIn.then(() => later(200));
  const snap = (id, v) => ({ id, exists: v !== undefined && v !== null, data: () => (v === undefined || v === null ? undefined : clone(v)) });
  const split = path => { const p = String(path).split('/'); if (p.length !== 2 || !p[0] || !p[1]) throw fail('invalid_argument', 'path must be collection/id'); return p; };
  function query(col, q) {
    return {
      limit: n => query(col, Object.assign({}, q, { limit: n })),
      orderBy: (field, dir) => query(col, Object.assign({}, q, { field, desc: dir === 'desc' })),
      get: async () => {
        await fresh();
        let docs = ids(col).map(id => [id, read(col, id)]).filter(x => x[1] !== undefined && x[1] !== null);
        if (q.field) docs.sort((a, b) => { const x = a[1][q.field], y = b[1][q.field]; return (x > y ? 1 : x < y ? -1 : 0) * (q.desc ? -1 : 1); });
        if (q.limit) docs = docs.slice(0, q.limit);
        return { docs: docs.map(x => snap(x[0], x[1])) };
      }
    };
  }
  const db = {
    doc: path => {
      const [col, id] = split(path);
      return { get: async () => { await fresh(); return snap(id, read(col, id)); }, set: async v => write(col, id, clone(v)), delete: async () => write(col, id, null) };
    },
    collection: col => query(col, {})
  };

  /* ---------- ear: what you say, word for word ----------
     mic.js records: it starts in the tap, ends by itself when you stop talking, and lets the microphone go at once. The sound goes to the backend's
     tutor function, which has Gemini write it down; neither the phone nor the backend keeps it */
  const TUTOR = CFG.tutor || (CFG.api ? CFG.api.replace(/trainer\/?$/, 'tutor') : ''), hasTutor = !!TUTOR && TUTOR !== CFG.api;
  async function tutor(body, ms) {
    for (let n = 0; ; n++) {
      let r = null, code = ''; const used = token, stop = typeof AbortController !== 'undefined' ? new AbortController() : null, timer = stop ? setTimeout(() => stop.abort(), ms) : 0;
      try {
        r = await fetch(TUTOR, Object.assign({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) }, stop ? { signal: stop.signal } : {}));
        const j = await r.json(); if (r.ok) return j; code = (j && j.error) || 'http';
      } catch (e) { code = e && e.name === 'AbortError' ? 'slow' : r ? 'http' : 'offline'; } finally { clearTimeout(timer); }
      if (r && r.status === 404) code = 'no_key'; // the function is not there yet
      if (r && r.status === 401) { if (used === token) { token = ''; ls.set(TOKEN, ''); gate(); } throw fail('auth'); }
      if (n >= 1 || (code !== 'busy' && code !== 'upstream' && code !== 'bad_reply')) throw fail(code);
      await new Promise(ok => setTimeout(ok, 1200));
    }
  }
  const base64 = buf => new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(String(f.result).split(',')[1] || ''); f.onerror = () => no(fail('read')); f.readAsDataURL(new Blob([buf])); });
  function ear() {
    const M = window.MicRec; if (!hasTutor || !M || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return null; // no microphone here
    let calm = 0; const quiet = () => { clearTimeout(calm); calm = setTimeout(M.idle, 9000); }; // the phone goes back to its own sound mode when nothing was read out
    return {
      /* call it inside a tap. o: max, hush (quiet that ends it), lead (time to start talking), all in seconds; level(0 to 1). ready: the microphone
         delivers sound. end: { audio: base64 WAV, said: seconds of speech, sec: seconds in all }, or an error with a code: denied (detail: user, or
         instant when the phone refused without asking), unavailable, silent, short, cancelled */
      listen: o => { clearTimeout(calm); const rec = M.start(o), end = rec.end.then(async r => { quiet(); return { audio: await base64(r.wav), said: r.said, sec: r.sec, why: r.why, stops: r.stops }; }, e => { quiet(); throw e; }); end.catch(() => {}); return { ready: rec.ready, end, stop: rec.stop, cancel: rec.cancel }; },
      hear: async audio => String((await tutor({ t: 'oye', audio }, 22000 + Math.round(audio.length / 40))).text || '')
    };
  }
  /* the ear behind the interface of a dictation: nothing is written while you talk, all of it when you stop */
  function dictationByEar(E) {
    const subs = { final: new Set(), partial: new Set(), state: new Set(), level: new Set() }, emit = (k, e) => subs[k].forEach(f => { try { f(e); } catch (err) { /* a listener's own error */ } }), on = k => f => { subs[k].add(f); return () => subs[k].delete(f); };
    let rec = null, job = null, asked = false; const send = async j => { const text = await E.hear(j.audio); if (job === j) { j.audio = ''; emit('final', { text: text + ' ' }); } };
    return {
      byEar: true, onFinal: on('final'), onPartial: on('partial'), onState: on('state'), onLevel: on('level'), said: () => (job ? job.said || 0 : 0), stops: () => (job && typeof job.stops === 'number' ? job.stops : null), // silences of a second or more in what was said
      start: opts => {
        if (rec) return Promise.reject(fail('busy')); asked = false;
        const me = E.listen(Object.assign({ max: 75, hush: 5, lead: 12, level: v => emit('level', v) }, (opts && opts.ear) || {})); rec = me; const j = job = { said: 0, audio: '' };
        j.p = me.end.then(async r => { j.said = r.said; j.stops = typeof r.stops === 'number' ? r.stops : null; j.audio = r.audio; await send(j); }).finally(() => { if (rec === me) rec = null; });
        j.p.catch(() => {}); me.end.then(() => { if (!asked) emit('state', { state: 'idle', reason: 'ended' }); }, () => { if (!asked) emit('state', { state: 'idle', reason: 'ended' }); });
        return me.ready.then(() => { emit('state', { state: 'listening' }); }, e => { rec = null; const x = fail(e.code === 'denied' ? 'not_granted' : e.code === 'cancelled' ? 'stopped' : 'unavailable', e.code); x.detail = e.detail; throw x; });
      },
      stop: async () => { asked = true; if (rec) rec.stop(); if (job) await job.p; },
      // a recording that could not be sent is kept until the next one: again() sends it once more
      kept: () => !!(job && job.audio), again: () => { const j = job; if (!j || !j.audio) return Promise.reject(fail('silent')); j.p = send(j); j.p.catch(() => {}); return j.p; },
      cancel: () => { asked = true; if (rec) rec.cancel(); rec = null; job = null; }
    };
  }

  /* ---------- dictation ---------- */
  function dictation() {
    const E = ear(); if (E) return dictationByEar(E);
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return null;
    const subs = { final: new Set(), partial: new Set(), state: new Set() };
    const emit = (k, e) => subs[k].forEach(f => { try { f(e); } catch (err) { /* a listener's own error */ } });
    const on = k => f => { subs[k].add(f); return () => subs[k].delete(f); };
    let rec = null, want = false, lang = 'es-ES', stopWait = null;
    const open = () => new Promise((resolve, reject) => {
      let started = false, r;
      try { r = new SR(); } catch (e) { reject(fail('unavailable')); return; }
      rec = r; r.lang = lang; r.continuous = true; r.interimResults = true;
      r.onstart = () => { started = true; emit('state', { state: 'listening' }); resolve(); };
      r.onresult = ev => {
        let part = '';
        for (let i = ev.resultIndex; i < ev.results.length; i++) {
          const res = ev.results[i], t = res[0] ? res[0].transcript : '';
          if (res.isFinal) emit('final', { text: t.trim() + ' ' }); else part += t;
        }
        emit('partial', { text: part });
      };
      r.onerror = ev => {
        const denied = ev.error === 'not-allowed' || ev.error === 'service-not-allowed';
        if (denied || ev.error === 'audio-capture' || ev.error === 'language-not-supported') want = false;
        if (!started) reject(fail(denied ? 'not_granted' : 'unavailable', ev.error));
      };
      r.onend = () => {
        if (rec !== r) return;
        // phones end recognition after a pause; keep listening until the trainer says stop
        if (want && started) { try { r.start(); return; } catch (e) { /* fall through to idle */ } }
        rec = null; const stopped = !want; want = false;
        if (!started) reject(fail('unavailable'));
        emit('state', { state: 'idle', reason: stopped ? 'stopped' : 'ended' });
        if (stopWait) { stopWait(); stopWait = null; }
      };
      try { r.start(); } catch (e) { rec = null; reject(fail('unavailable')); }
    });
    return {
      onFinal: on('final'), onPartial: on('partial'), onState: on('state'),
      start: opts => { if (rec) return Promise.reject(fail('busy')); lang = opts && opts.language === 'es' ? 'es-ES' : (opts && opts.language) || 'es-ES'; want = true; return open().catch(e => { want = false; rec = null; throw e; }); },
      stop: () => new Promise(resolve => {
        want = false; if (!rec) { resolve(); return; }
        stopWait = resolve; setTimeout(() => { if (stopWait === resolve) { stopWait = null; resolve(); } }, 1500);
        try { rec.stop(); } catch (e) { stopWait = null; resolve(); }
      })
    };
  }

  /* ---------- sample: corrections, through the tutor function (GEMINI_API_KEY) or Claude (ANTHROPIC_API_KEY) on the backend ---------- */
  function sample() {
    if (!CFG.api) return null;
    const b64 = file => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(fail('images_unavailable')); fr.readAsDataURL(file); });
    return {
      limits: async () => ({ images: { maxCount: 4 } }),
      json: async (prompt, opts) => {
        const files = (opts && opts.images) || [];
        const images = await Promise.all(files.map(async f => ({ type: f.type || 'image/png', data: await b64(f) })));
        try {
          if (hasTutor) { try { return await tutor({ t: 'json', prompt, images }, 45000); } catch (e) { if (e.code !== 'no_key' && e.code !== 'unavailable' && e.code !== 'task') throw e; } } // no such function, or no key: Claude, if the server has one
          return await call('ai', { prompt, images });
        }
        catch (e) { throw fail(e.code === 'no_key' ? 'sampling_disabled' : e.code === 'auth' ? 'session_expired' : ['busy', 'quota', 'offline'].indexOf(e.code) >= 0 ? e.code : 'unavailable', e.code); }
      }
    };
  }

  /* ---------- a phone speaks only after a tap: an empty sentence on the first one lets the phone's own voice be used later ---------- */
  if (window.speechSynthesis && typeof SpeechSynthesisUtterance !== 'undefined') {
    const first = e => {
      if (e && e.target && e.target.closest && e.target.closest('[data-act=oye],[data-act=rec]')) return;
      ['touchend', 'click', 'keydown'].forEach(k => document.removeEventListener(k, first, true));
      try { if (!speechSynthesis.speaking && !speechSynthesis.pending) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); } } catch (e) { /* no voice on this phone */ }
    };
    ['touchend', 'click', 'keydown'].forEach(k => document.addEventListener(k, first, true));
  }

  /* ---------- tts: natural voices from the backend's voz function (needs GEMINI_API_KEY set on it) ---------- */
  function tts() {
    const url = CFG.voz || (CFG.api ? CFG.api.replace(/trainer\/?$/, 'voz') : '');
    if (!url || url === CFG.api || !window.fetch || !window.caches || !(window.crypto && crypto.subtle) || typeof Audio === 'undefined') return null;
    const au = new Audio(); au.preload = 'auto';
    try { au.preservesPitch = true; au.webkitPreservesPitch = true; } catch (e) { /* older browsers */ }
    // phones play sound only after a tap: a silent moment on a tap lets later sentences play. It is tried on every tap until the phone has
    // really played something (a finger going down does not count as a tap there; lifting it does), and again if the phone blocks a sentence
    const silent = () => { const n = 400, b = new DataView(new ArrayBuffer(44 + n)), w = (o, s) => { for (let i = 0; i < s.length; i++) b.setUint8(o + i, s.charCodeAt(i)); };
      w(0, 'RIFF'); b.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true); b.setUint32(24, 8000, true); b.setUint32(28, 8000, true); b.setUint16(32, 1, true); b.setUint16(34, 8, true); w(36, 'data'); b.setUint32(40, n, true);
      for (let i = 0; i < n; i++) b.setUint8(44 + i, 128); return URL.createObjectURL(new Blob([b.buffer], { type: 'audio/wav' })); };
    const TAP = ['touchend', 'pointerup', 'click', 'keydown']; let unlocked = false, hushSrc = '';
    const opened = () => { if (!unlocked) { unlocked = true; TAP.forEach(k => document.removeEventListener(k, unlock, true)); } };
    const arm = () => { unlocked = false; TAP.forEach(k => document.addEventListener(k, unlock, true)); };
    function unlock() { if (unlocked || cur) return; try { hushSrc = hushSrc || silent(); au.src = hushSrc; const p = au.play(); if (p && p.then) p.then(opened, () => { /* the next tap tries again */ }); } catch (e) { /* the next tap tries again */ } }
    // sentences heard once stay on the phone (this cache is not one the service worker clears)
    const CACHE = 'voz-es-v1', mem = new Map(), inflight = new Map(), queue = []; let off = 0, offTok = '', cool = 0, busy = 0, lastErr = ''; const isOff = () => Date.now() < off && offTok === token; // a new sign-in asks again
    const hash = async s => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))).slice(0, 16).map(x => x.toString(16).padStart(2, '0')).join('');
    const keyOf = async k => new Request(location.origin + '/__voz/' + k.slice(0, k.indexOf('|')) + '/' + await hash(k));
    // two requests at a time; a sentence someone is waiting for goes first and may use two more places. Each sentence being fetched has a
    // small record: now (someone is waiting), go (its turn in the queue), wake (ends its pause before another try)
    const pump = () => { while (queue.length && busy < (queue[0].now ? 4 : 2)) { busy++; queue.shift().go(); } };
    const slot = st => new Promise(go => { st.go = go; if (st.now) queue.unshift(st); else queue.push(st); pump(); });
    const free = () => { busy--; pump(); };
    const nap = (st, ms) => new Promise(r => { const t = setTimeout(r, ms); st.wake = () => { clearTimeout(t); r(); }; });
    const hurry = st => { if (st.now) return; st.now = true; const i = queue.indexOf(st); if (i > 0) { queue.splice(i, 1); queue.unshift(st); } if (i >= 0) pump(); else if (st.wake) st.wake(); };
    // one sentence from the server: a busy or failing server is asked again, up to three times, before giving up
    async function get(st, text, voice) {
      for (let n = 0; ;) {
        if (isOff()) throw fail(lastErr || 'unavailable');
        if (!st.now && cool > Date.now()) await nap(st, cool - Date.now());
        await slot(st); if (!st.now && cool > Date.now()) { free(); continue; } // the server got busy while this one was in the queue
        let r = null, code = '';
        try {
          const stop = typeof AbortController !== 'undefined' ? new AbortController() : null, t = stop ? setTimeout(() => stop.abort(), 25000) : 0;
          try { r = await fetch(url, Object.assign({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ text, voice }) }, stop ? { signal: stop.signal } : {})); if (r.ok) { const b = await r.blob(); return r.headers && r.headers.get && r.headers.get('x-voz') ? { otra: b } : b; } }
          finally { clearTimeout(t); }
          let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
          code = (j && j.error) || 'http';
        } catch (e) { code = 'offline'; } finally { free(); }
        lastErr = code;
        // not set up yet, or signed out: stop asking for a while
        if (code === 'no_key' || (r && r.status === 401)) { off = Date.now() + 10 * 60e3; offTok = token; throw fail(code); }
        if (++n >= 3 || (r && r.status === 400) || navigator.onLine === false) throw fail(code);
        const wait = code === 'busy' ? 5000 * n : 1000 * n; if (code === 'busy') cool = Date.now() + wait;
        await nap(st, wait);
      }
    }
    /* a round in one go. On the free plan each voice model answers ten times a day, and one request for each sentence used the good ones up in the first round: then others read on.
       So up to 14 sentences travel together; the server makes what it has not got, and each is fetched from there, ready to play. One after the other, not all at once */
    const lotes = new Map(), LOTE = 14; let cola = Promise.resolve();
    async function pide(L, voice) {
      if (isOff() || navigator.onLine === false) return { ok: [] }; const stop = typeof AbortController !== 'undefined' ? new AbortController() : null, t = stop ? setTimeout(() => stop.abort(), 100000) : 0;
      try { const r = await fetch(url, Object.assign({ method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ texts: L, voice }) }, stop ? { signal: stop.signal } : {})), j = await r.json(); return { ok: Array.isArray(j.ok) ? j.ok : [], error: j.error || (r.ok ? '' : 'http') }; }
      catch (e) { return { ok: [], error: 'offline' }; } finally { clearTimeout(t); }
    }
    function trae(texts, voice) {
      const L = Array.from(new Set((texts || []).filter(Boolean).map(String))).filter(t => { const k = voice + '|' + t; return !mem.has(k) && !inflight.has(k) && !lotes.has(k); }).slice(0, 3 * LOTE);
      for (let i = 0; i < L.length; i += LOTE) {
        const G = L.slice(i, i + LOTE), p = cola = cola.then(async () => {
          let c = null; try { c = await caches.open(CACHE); } catch (e) { /* storage blocked */ } const ya = [], no = []; for (const t of G) ((c && await c.match(await keyOf(voice + '|' + t))) ? ya : no).push(t);
          if (!no.length) return ya; const j = await pide(no, voice), hay = new Set(j.ok);
          return ya.concat(no.filter(t => hay.has(t)), j.error && ['busy', 'offline', 'no_key'].indexOf(j.error) < 0 ? no.filter(t => !hay.has(t)).slice(0, 3) : []); // not to be had together: the next few one by one, the rest when their turn comes
        }).catch(() => []);
        G.forEach(t => lotes.set(voice + '|' + t, p)); p.then(R => { G.forEach(t => { if (lotes.get(voice + '|' + t) === p) lotes.delete(voice + '|' + t); }); R.forEach(t => audio(t, voice).catch(() => {})); });
      }
    }
    function audio(text, voice, now) {
      const k = voice + '|' + text; if (mem.has(k)) return Promise.resolve(mem.get(k));
      const old = inflight.get(k); if (old) { if (now) hurry(old.st); return old.p; }
      const st = { now: !!now, go: null, wake: null }, p = (async () => {
        const key = await keyOf(k); let cache = null, blob = null; try { cache = await caches.open(CACHE); } catch (e) { /* storage blocked: it still plays */ }
        const hit = cache ? await cache.match(key) : null; if (hit) blob = await hit.blob();
        // on its way with the rest of its round: somebody waiting gives it a moment, anybody else waits for it
        const viene = (!blob || !blob.size) && lotes.get(k); if (viene) await (st.now ? Promise.race([viene, new Promise(r => setTimeout(r, 1500))]) : viene).catch(() => {});
        if (!blob || !blob.size) { blob = await get(st, text, voice); lastErr = ''; const otra = blob && blob.otra; if (otra) blob = otra; /* another reader, for want of a better one today: heard, and not kept on the phone */ else if (cache) { try { await cache.put(key, new Response(blob, { headers: { 'content-type': blob.type || 'audio/wav' } })); } catch (e) { /* storage full: still plays */ } } }
        const src = URL.createObjectURL(blob); mem.set(k, src);
        if (mem.size > 60) { const [k0, s0] = mem.entries().next().value; mem.delete(k0); if (s0 !== au.src) URL.revokeObjectURL(s0); } // keep memory small; the cache still has it
        return src;
      })();
      inflight.set(k, { p, st }); p.then(() => inflight.delete(k), () => inflight.delete(k));
      return p;
    }
    // sentences change every day: the phone keeps the last 400 (about 60 MB) and lets the oldest go
    setTimeout(async () => { try { const c = await caches.open(CACHE), L = await c.keys(); for (const x of L.slice(0, Math.max(0, L.length - 400))) await c.delete(x); } catch (e) { /* next time */ } }, 15000);
    // a copy that would not play is thrown away, so the next try fetches a new one
    const forget = async k => { mem.delete(k); try { await (await caches.open(CACHE)).delete(await keyOf(k)); } catch (e) { /* nothing kept */ } };
    let cur = null, drop = null, turn = 0; // cur ends the sentence playing now; drop gives up the one still loading
    const stop = () => { turn++; if (drop) { const d = drop; drop = null; d(); } try { au.pause(); } catch (e) { /* ignore */ } if (cur) { const c = cur; cur = null; c(); } };
    arm();
    return {
      // resolves when the sentence has been read out. Rejects when it cannot be: 'slow' (not here within opts.wait; it keeps loading for the
      // next time), 'blocked' (the phone wants a tap first), 'play', 'stopped', or the server's reason. opts.on: called when the sound starts
      speak: (text, opts) => new Promise((resolve, reject) => {
        const o = opts || {}, voice = o.voice || 'Kore', t = String(text || ''), k = voice + '|' + t; stop();
        const my = turn; let done = false, guard = 0, begun = false, timer = 0;
        const fin = (f, x) => { if (done) return; done = true; clearTimeout(timer); clearInterval(guard); f(x); };
        const giveUp = () => fin(reject, fail('stopped')), ready = () => { clearTimeout(timer); if (drop === giveUp) drop = null; };
        const load = again => { drop = giveUp; timer = setTimeout(() => { if (drop === giveUp) drop = null; fin(reject, fail('slow')); }, o.wait || 4500); audio(t, voice, true).then(s => { if (done || my !== turn) return; ready(); start(s, again); }, e => { ready(); fin(reject, e); }); };
        const start = (src, again) => {
          try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
          const mine = () => { if (cur === mine) cur = null; if (window.MicRec) MicRec.idle(); fin(resolve); }; cur = mine;
          const broke = code => {
            if (cur !== mine) return; cur = null; clearInterval(guard);
            if (code === 'play' && !again) { drop = giveUp; forget(k).then(() => { if (!done && my === turn) load(true); }); return; }
            if (code === 'blocked') arm(); fin(reject, fail(code));
          };
          au.onended = mine; au.onerror = () => broke('play');
          au.onplaying = () => { if (cur !== mine || begun) return; begun = true; opened(); if (o.on) o.on(); };
          au.src = src; au.playbackRate = o.rate || 1;
          const p = au.play(); if (p && p.catch) p.catch(e => broke(e && e.name === 'NotAllowedError' ? 'blocked' : e && e.name === 'AbortError' ? 'stopped' : 'play'));
          // a sound that stalls (a call, the screen going off) must not leave the app waiting for its end
          let at = -1, still = 0; guard = setInterval(() => { const c = au.currentTime || 0; if (c > at + 0.01) { at = c; still = 0; } else if (++still >= 6) { if (begun) mine(); else broke('stuck'); } }, 700);
        };
        load(false);
      }),
      state: () => (isOff() ? lastErr : ''),
      // fetch sentences that are about to be read so they play at once
      prefetch: (texts, voice) => trae(texts, voice || 'Kore'),
      // is the voice service up? '' when it is, else the reason
      ping: async () => { try { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"ping":true}' }), j = await r.json(); return j && j.key === false ? 'no_key' : j && j.ok ? '' : (j && j.error) || 'http'; } catch (e) { return 'offline'; } },
      stop
    };
  }

  const caps = { db: () => (CFG.api ? signedIn.then(() => db) : null), ear: () => (CFG.api ? signedIn.then(ear) : null), mind: () => (CFG.api && hasTutor ? signedIn.then(() => ({ json: prompt => tutor({ t: 'json', prompt }, 32000), fix: (text, written) => tutor({ t: 'corrige', text, written: !!written }, 45000) })) : null), dictation, sample, tts: () => (CFG.api ? signedIn.then(tts) : null) };
  window.claude = { use: async name => (caps[name] ? caps[name]() : null) };

  /* ---------- installable, and usable with no signal ---------- */
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    // A new version takes over: load the page again, but only on the home page with nothing open (mkHome), where there is nothing to lose. Anywhere else it waits until you are back there.
    const PART = 'v24.0', PAGE = (document.querySelector('meta[name=version]') || {}).content || '', ONCE = 'mk-es-cambio'; // this file's version, and the page's
    let had = !!navigator.serviceWorker.controller, waiting = 0, gone = false;
    const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
    const renew = () => { if (!gone && !typing() && (!window.mkHome || window.mkHome())) { gone = true; clearInterval(waiting); location.reload(); } };
    const pending = () => { if (!waiting) { waiting = setInterval(renew, 1500); renew(); } };
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) pending(); had = true; }); // the very first one is no news: the page came from the server
    // the page of one version with this file of another, when the change fell between the two: load both again, once
    if (PAGE !== PART) { let k = ''; try { k = sessionStorage.getItem(ONCE); sessionStorage.setItem(ONCE, PAGE + PART); } catch (e) { k = PAGE + PART; } if (k !== PAGE + PART) pending(); }
    // An app on the home screen stays open for days, and the browser itself only looks for a new version when a page is loaded: so look each time you come back to it
    addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').then(reg => {
        let last = Date.now();
        const look = n => { last = Date.now(); reg.update().catch(() => { last = 0; if (n < 3) setTimeout(() => look(n + 1), 3000); }); }; // no signal yet, as right after waking the phone
        // a version that could not be taken because its files were not all there yet: again in a minute, for as long as GitHub may need
        let tries = 0; reg.addEventListener('updatefound', () => { const w = reg.installing; if (w) w.addEventListener('statechange', () => { if (w.state === 'redundant' && !waiting && tries++ < 12) setTimeout(() => look(3), 6e4); }); });
        document.addEventListener('visibilitychange', () => { if (!waiting && document.visibilityState === 'visible' && Date.now() - last > 6e4) look(1); });
      }).catch(() => { /* the app still works online */ });
    });
  }
  // ask the browser not to evict saved progress when the phone runs low on space
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
})();
