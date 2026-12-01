/* Platform layer for the standalone app.
   Inside Claude the trainer got its database, dictation, voice and Claude calls from the artifact
   runtime through window.claude.use(name). This file provides the same capabilities for a phone
   browser, so the trainer code in index.html runs unchanged:

     db         the trainer's documents, kept in your own backend (config.js) behind a passphrase,
                with a copy on the device so it opens and saves with no signal
     dictation  the browser's speech recognition, where the browser has one
     tts        not provided: the trainer falls back to the phone's own Spanish voice
     sample     corrections and screenshot import, through the same backend
*/
(() => {
  const CFG = window.MK_CONFIG || {};
  const fail = (code, message) => Object.assign(new Error(message || code), { code });
  const ls = { get: (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } } };

  /* ---------- backend ---------- */
  const TOKEN = 'mk-es-token', CACHE = 'mk-es-remote-v1', OUTBOX = 'mk-es-outbox-v1';
  let token = ls.get(TOKEN, '');
  async function call(action, body, anon) {
    let r;
    try {
      r = await fetch(CFG.api, { method: 'POST', headers: Object.assign({ 'content-type': 'application/json' }, anon ? {} : { authorization: 'Bearer ' + token }), body: JSON.stringify(Object.assign({ action }, body || {})) });
    } catch (e) { throw fail('offline'); }
    let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
    if (r.status === 401 && !anon) { token = ''; ls.set(TOKEN, ''); gate(); }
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
  const read = (col, id) => { const k = col + '/' + id; if (k in outbox) return outbox[k]; return cache && cache[col] ? cache[col][id] : undefined; };
  const ids = col => { const s = new Set(Object.keys((cache && cache[col]) || {})); for (const k in outbox) { if (k.startsWith(col + '/')) s.add(k.slice(col.length + 1)); } return Array.from(s); };
  function pull() {
    if (pulling) return pulling;
    pulling = call('pull').then(r => {
      const c = {}; for (const d of r.docs || []) (c[d.col] = c[d.col] || {})[d.id] = d.data;
      cache = c; ls.set(CACHE, cache); lastPull = Date.now();
    }).finally(() => { pulling = null; });
    return pulling;
  }
  // before a read: bring the device up to date, but never keep the trainer waiting on a bad connection
  async function fresh() {
    await signedIn;
    if (navigator.onLine === false || Date.now() - lastPull < 30000) return;
    const p = pull().catch(() => {});
    await Promise.race([p, new Promise(r => setTimeout(r, cache ? 3000 : 12000))]);
  }
  async function flush() {
    if (flushing || !token) return; const keys = Object.keys(outbox); if (!keys.length) return;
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
  addEventListener('online', () => later(200));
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

  /* ---------- dictation: the browser's speech recognition ---------- */
  function dictation() {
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

  /* ---------- sample: Claude, through the backend (needs ANTHROPIC_API_KEY set on the server function) ---------- */
  function sample() {
    if (!CFG.api) return null;
    const b64 = file => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(fail('images_unavailable')); fr.readAsDataURL(file); });
    return {
      limits: async () => ({ images: { maxCount: 4 } }),
      json: async (prompt, opts) => {
        const files = (opts && opts.images) || [];
        const images = await Promise.all(files.map(async f => ({ type: f.type || 'image/png', data: await b64(f) })));
        try { return await call('ai', { prompt, images }); }
        catch (e) { throw fail(e.code === 'no_key' ? 'sampling_disabled' : e.code === 'auth' ? 'not_granted' : 'unavailable', e.code); }
      }
    };
  }

  const caps = { db: () => (CFG.api ? signedIn.then(() => db) : null), dictation, sample, tts: () => null };
  window.claude = { use: async name => (caps[name] ? caps[name]() : null) };

  /* ---------- installable, and usable with no signal ---------- */
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    // a new version takes over: reload into it, but never in the middle of an exercise
    const hadOne = !!navigator.serviceWorker.controller; let reloading = false;
    const reload = () => { if (!reloading) { reloading = true; location.reload(); } };
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadOne) return;
      if (!window.mkIdle || window.mkIdle()) reload();
      else document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') reload(); }, { once: true });
    });
    addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => { /* the app still works online */ }); });
  }
  // ask the browser not to evict saved progress when the phone runs low on space
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
})();
