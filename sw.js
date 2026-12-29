/* Service worker: keeps the app on the phone, so it opens at once and with no signal.
   To publish a change, give it a new number in four places: here, in the first lines of index.html, and on the first line of platform.js and mic.js
   (test-env/numero.mjs does it). The phone takes the new version when the app is opened and when you come back to it: all of it, or nothing. */
const VERSION = 'v19.2';
const CACHE = 'mk-es-' + VERSION;
const SHELL = ['./', 'index.html', 'config.js', 'mic.js', 'platform.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
const NUMBERED = ['./', 'index.html', 'platform.js', 'mic.js'];

/* A version is only put on the phone when every file has arrived and the numbered ones really are of this version. The browser keeps each file for ten minutes ("reload" goes past that),
   and so do GitHub's own servers, each file by its own clock, whatever is asked: shortly after publishing they may still hand out the old page. Then this fails, the version on the phone
   stays whole, and the next look tries again. */
self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    try {
      await c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })));
      for (const f of NUMBERED) { const t = await (await c.match(f)).text(); if (t.indexOf('version" content="' + VERSION + '"') < 0 && t.indexOf('version ' + VERSION + ' ') < 0) throw new Error(f + ' is not of ' + VERSION + ' yet'); }
    } catch (x) { await caches.delete(CACHE); throw x; }
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('mk-es-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url), own = url.origin === location.origin;
  const fonts = url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com';
  if (!own && !fonts) return;
  e.respondWith(caches.open(CACHE).then(async c => {
    const hit = await c.match(req, { ignoreSearch: own });
    if (hit && own) return hit; // the app itself is never renewed file by file: that could leave an old page with a new script
    const net = fetch(req);
    if (fonts) e.waitUntil(net.then(r => (r.ok || r.type === 'opaque' ? c.put(req, r.clone()) : null)).catch(() => { /* no signal: the copy stays */ }));
    return hit || net.catch(() => (req.mode === 'navigate' ? c.match('index.html') : Response.error()));
  }));
});
