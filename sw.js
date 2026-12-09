const V = 'v103';
const SHELL = ['./', './index.html', './app.js', './style.css', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const SHELL_RE = /^(index\.html|app\.js|style\.css|manifest\.webmanifest|icon-192\.png|icon-512\.png)$/;
self.addEventListener('install', e => {
  e.waitUntil(caches.open('shell-' + V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('shell-') && k !== 'shell-' + V) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== location.origin) return;
  const base = new URL(self.registration.scope).pathname;          // GitHub Pages 子路径
  const rel = u.pathname.startsWith(base) ? u.pathname.slice(base.length) : u.pathname;
  if (/^data\/a\/v[^/]+\/[0-9a-f]{16}\.mp3$/.test(rel)) return e.respondWith(cacheFirst('clips', req));
  if (rel === 'data/manifest.json') return e.respondWith(networkFirst('data', req, 8000));
  if (rel === '' || SHELL_RE.test(rel)) return e.respondWith(networkFirst('shell-' + V, req, 4000));
});
async function cacheFirst(name, req) {
  const c = await caches.open(name);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const r = await fetch(req.url);
  if (r.ok) await c.put(req.url, r.clone());
  return r;
}
async function networkFirst(name, req, ms) {
  const c = await caches.open(name);
  const key = new URL(req.url).pathname;
  try {
    const r = await Promise.race([
      fetch(req.url, { cache: 'no-cache' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
    ]);
    if (r.ok) await c.put(key, r.clone());
    else if (r.status >= 500) { const hit = await c.match(key); if (hit) return hit; }
    return r;
  } catch (err) {
    const hit = await c.match(key);
    if (hit) return hit;
    throw err;
  }
}
