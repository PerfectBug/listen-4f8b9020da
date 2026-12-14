const V = 'v103-preview';   // 缓存名与正式版隔离
const SHELL = ['./', './index.html', './app.js', './style.css', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
const SHELL_RE = /^(index\.html|app\.js|style\.css|manifest\.webmanifest|icon-192\.png|icon-512\.png)$/;
const CORE = ['./index.html', './app.js', './style.css'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open('shell-' + V);
    // 逐个 add + allSettled：原来 addAll 是全有或全无，icon-512.png 一旦 404 整个 install 失败、离线能力全无。
    // 只有核心三个（index/app/style）失败才 reject。
    const rs = await Promise.allSettled(SHELL.map(u => c.add(u)));
    const coreFailed = rs.some((r, i) => r.status === 'rejected' && CORE.includes(SHELL[i]));
    if (coreFailed) throw new Error('core shell failed');
    // 清单也进 precache：原来首次安装时 SW 还没接管页面，manifest 请求发生在 claim 之前，
    // 装完第一次打开后立刻离线就是空列表 + 报错（实测 words: 0）。
    try { const d = await caches.open('data'); await d.add('data/manifest.json'); } catch (err) { /* 清单缺失不阻断安装 */ }
    await self.skipWaiting();
  })());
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
  if (rel === 'data/manifest.json') return e.respondWith(networkFirst('data', req, 3000));
  if (rel === '' || SHELL_RE.test(rel)) return e.respondWith(staleWhileRevalidate('shell-' + V, req));
});

async function cacheFirst(name, req) {
  const c = await caches.open(name);
  const hit = await c.match(req.url);
  if (hit) return hit;
  const r = await fetch(req.url);
  if (r.ok) await c.put(req.url, r.clone());
  return r;
}

/* shell 用 stale-while-revalidate：原来 networkFirst + cache:'no-cache' 每次打开都要重下 108KB
   （实测两次打开 shell 传输都是 108,538 B，一次都没走缓存），地铁弱网下启动层要等 8 秒
   （shell 4s 超时 + manifest 8s 超时叠加）。SWR 先返回缓存立即可用，同时后台更新。
   注意：app.js 的版本更新依赖 sw.js 自身字节变化触发安装，所以 APP_VERSION 与 V 必须同步。 */
async function staleWhileRevalidate(name, req) {
  const c = await caches.open(name);
  const key = new URL(req.url).pathname;
  const hit = await c.match(key);
  const net = fetch(req.url, { cache: 'no-cache' })
    .then(async r => { if (r && r.ok) await c.put(key, r.clone()); return r; })
    .catch(() => null);
  if (hit) { net.catch(() => {}); return hit; }       // 后台更新不阻塞响应，失败静默
  const r = await net;
  if (r) return r;
  throw new Error('offline and no cache: ' + key);
}

async function networkFirst(name, req, ms) {
  const c = await caches.open(name);
  const key = new URL(req.url).pathname;
  let tm = 0;
  try {
    const r = await Promise.race([
      fetch(req.url, { cache: 'no-cache' }),
      new Promise((_, rej) => { tm = setTimeout(() => rej(new Error('timeout')), ms); }),
    ]);
    clearTimeout(tm);                                   // 原来定时器从不 clear，每次请求都留一个 4s/8s 的定时器
    if (r.ok) await c.put(key, r.clone());
    else if (r.status >= 500) { const hit = await c.match(key); if (hit) return hit; }
    return r;
  } catch (err) {
    clearTimeout(tm);
    const hit = await c.match(key);
    if (hit) return hit;
    throw err;
  }
}
