'use strict';
/* ---------- 存储 ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('al.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('al.' + k, JSON.stringify(v)); } catch (e) {} },
};
const APP_VERSION = 'v121';                    // 前端版本：改前端就 +1，方便确认手机上拿到的是哪一版
const DATA = 'data/';                       // GitHub Pages 相对路径，无访问码 / key 门槛
const clipUrl = h => DATA + 'a/v' + ((M && M.audio_version) || '0') + '/' + h + '.mp3';   // 版本号进路径

const DEFAULTS = { reps: 0, def: false, ex: false, gap: 1500, rate: 1, loop: true, hide: false, resumeState: true, msCard: true, struct: 'std' };   // reps=0 跟随清单的 play 规则   // 片段自带词间停顿，gap 是额外停顿   // msCard=false：不注册媒体会话，灵动岛/锁屏不再出现播放卡片   // struct=播放结构预设（见 STRUCTS）
const S = Object.assign({}, DEFAULTS, store.get('settings_v3', {}));
// 档位从 5 档（按清单/0.5/1/1.5/2 秒）改成 4 档后，老用户存的 gap=0 不在合法值里：
// 播放走 Number(S.gap || 1500) 正常，但设置面板四个按钮全不选中、读屏连听四个「未选中」。这里迁移掉。
if (![500, 1000, 1500, 2000].includes(Number(S.gap))) { S.gap = 1500; store.set('settings_v3', S); }
const positions = store.get('pos', {});   // 每个列表各自记住的位置 {id, after:[后续单词], t}
let M = null;                              // 当前清单
const lists = new Map();
let curKey = store.get('list', 'all');
let curId = null;
let manualReveal = false;
let blindOn = false;                        // 先听后看：单词卡和列表一起遮
function setBlind(on) {
  if (blindOn === on) return;
  blindOn = on;
  const n = $('now'), app = $('app'), t = $('lhTitle');
  if (n) n.classList.toggle('hidden', on);
  if (app) app.classList.toggle('blind', on);
  if (t) {
    if (on) t.textContent = '先听后看 · 点按显示';
    else { const l = lists.get(curKey); if (l) t.textContent = l.name + ' · ' + l.ids.length + ' 词'; }
  }
  try { renderList(); highlight(false); } catch (e) {}   // 重建列表后必须补 highlight，否则当前行高亮/竖条/aria-current 全丢      // 列表项的 aria-label 盲听时不带单词（不泄露答案），切换时要重新生成
  updateMediaSession();
}
function revealNow() {                      // 点单词卡或列表：先揭示当前词，不切词
  if (!S.hide || !blindOn) return false;
  manualReveal = true;
  setBlind(false);
  return true;
}
let sleepAt = 0;

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const audio = document.createElement('audio');
audio.preload = 'auto';
document.body.appendChild(audio);
let statusTimer = 0;
function status(msg, sticky) {
  $('status').textContent = msg || '';
  clearTimeout(statusTimer);
  if (msg && !sticky) statusTimer = setTimeout(() => { $('status').textContent = ''; }, 6000);
}

/* ---------- 位置：按单词 ID 记忆，列表更新后仍能找回 ---------- */
function locateIn(key) {
  const L = lists.get(key);
  if (!L || !L.ids.length) return null;
  const p = positions[key];
  if (!p) return L.ids[0];
  if (L.index.has(p.id)) {
    const seq = seqOf(L);
    if (p.pos != null && seq[p.pos] === p.id) L.curPos = p.pos;   // 恢复到上次那次出现
    return p.id;
  }
  for (const a of p.after || []) if (L.index.has(a)) return a;   // 上次那个词已不在本档：接着它后面的词
  return L.ids[0];
}
function savePos(key, id, pos) {
  const L = lists.get(key);
  if (!L || !id) return;
  const seq = seqOf(L);
  const i = pos != null ? pos : seq.indexOf(id);
  const after = i < 0 ? ((positions[key] && positions[key].after) || []) : seq.slice(i + 1, i + 301);
  positions[key] = { id, pos: i, after, t: Date.now() };      // pos：强化档重复词靠它区分是第几次出现
  store.set('pos', positions);
}
let sessionOrder = [];
/* 播放序列：强化档的 seq 含重复词（同一词出现 2~3 次），其余档 seq 缺省即 ids。
   位置用 L.curPos 记，不能靠 id 反查 —— 重复词的 id 在序列里出现多次。
   nextOf/prevOf 把算出的位置写进 L.pendingPos，setCurrent 再消费它。 */
function seqOf(L) { return (L && (L.seq || L.ids)) || []; }
/* 当前播放位置是该词的第几遍；只出现 1 次的词返回 null（不显示，避免满屏 1/1） */
function occOf(L, id, pos) {
  const arr = L && L.occ && L.occ.get(id);
  if (!arr || arr.length < 2) return null;
  const k = arr.indexOf(pos);
  return k < 0 ? null : { n: k + 1, total: arr.length };
}
function nextOf(id, fromPos) {
  const L = lists.get(curKey);
  const seq = seqOf(L);
  if (!seq.length) return null;
  let i;
  if (fromPos != null) i = fromPos;
  else if (id === curId && L.curPos >= 0) i = L.curPos;
  else if (L.index.has(id)) i = seq.lastIndexOf(id);
  else {                                // 播放途中列表更新、这个词移出了本档
    const j = sessionOrder.indexOf(id);
    for (let k = j + 1; j >= 0 && k < sessionOrder.length; k++) if (L.index.has(sessionOrder[k])) { L.pendingPos = null; return sessionOrder[k]; }
    L.pendingPos = 0;
    return seq[0];
  }
  i += 1;
  if (i >= seq.length) { if (!S.loop) return null; i = 0; }
  L.pendingPos = i;
  return seq[i];
}
function prevOf(id, fromPos) {
  const L = lists.get(curKey);
  const seq = seqOf(L);
  if (!seq.length) return null;
  let i;
  if (fromPos != null) i = fromPos;
  else if (id === curId && L.curPos >= 0) i = L.curPos;
  else i = seq.indexOf(id);
  if (i == null || i <= 0) { if (!S.loop) return null; i = seq.length; }
  L.pendingPos = i - 1;
  return seq[i - 1];
}

/* ---------- 音频片段 ---------- */
const silenceSet = new Set();
const memCache = new Map();
/* ---------- 本地缓存容量：最多「列表长度 × 2」个片段（静音片段常驻不计入）；
   空间不够时先清不在列表里的，再清最久没用的（按最后使用时间） ---------- */
let clipT = store.get('clipT', {});            // {片段哈希: 最后使用时间}
function clipHash(url) { const m = url.match(/\/([0-9a-f]{16})\.mp3$/); return m ? m[1] : null; }
// clipT 写回防抖：原来每访问一个片段就同步写一次 localStorage（实测冷开 6 秒 90 次 setItem、28KB，
// 满容量时单次 JSON 15KB），会跟播放/手势抢帧。改成内存里改、2 秒后或页面隐藏时统一落盘。
let clipTDirty = false, clipTTimer = 0;
function flushClipT() { if (clipTDirty) { clipTDirty = false; clearTimeout(clipTTimer); store.set('clipT', clipT); } }
function touchClip(h) {
  if (!h) return;
  clipT[h] = Date.now();
  clipTDirty = true;
  clearTimeout(clipTTimer);
  clipTTimer = setTimeout(flushClipT, 2000);
}
addEventListener('pagehide', flushClipT);
addEventListener('visibilitychange', () => { if (document.hidden) flushClipT(); });
function listHashes() {
  const s = new Set();
  if (M) for (const l of M.lists) for (const id of l.ids) { const w = M.words[id]; if (w) for (const h of wordHashes(w)) s.add(h); }
  return s;
}
function clipCap() { return M ? new Set([].concat(...M.lists.map(l => l.ids))).size * 2 * 3 : 0; }   // 按词算：最多 2 倍词数，每词 3 个片段
async function enforceClipCap(extra) {
  if (!window.caches || !M) return;
  try {
    const c = await caches.open('clips');
    const sil = new Set(Object.values(M.silence || {}));
    const need = listHashes();
    const items = [];
    for (const r of await c.keys()) {
      const h = clipHash(r.url);
      if (!h || sil.has(h)) continue;
      items.push({ r, h, t: clipT[h] || 0, inList: need.has(h) });
    }
    let total = items.length + (extra || 0);
    const cap = clipCap();
    if (total <= cap) return;
    const order = items.filter(x => !x.inList).sort((x, y) => x.t - y.t)
      .concat(items.filter(x => x.inList).sort((x, y) => x.t - y.t));
    for (const x of order) {
      if (total <= cap) break;
      await c.delete(x.r);
      delete clipT[x.h];
      total--;
    }
    store.set('clipT', clipT);
  } catch (e) { console.warn('enforceClipCap', e); }
}
async function cachePut(url, buf) {          // 主动写入缓存：首次访问时 SW 还没接管页面也能缓存
  if (!window.caches) return;
  try {
    const c = await caches.open('clips');
    if (!(await c.match(url))) {
      await enforceClipCap(1);               // 空间不够先清理
      await c.put(url, new Response(buf, { headers: { 'Content-Type': 'audio/mpeg' } }));
    }
    touchClip(clipHash(url));
  } catch (e) { /* 缓存写不进去不影响播放 */ }
}
async function cacheGet(url) {
  if (!window.caches) return null;
  try {
    const hit = await caches.open('clips').then(c => c.match(url));
    if (!hit) return null;
    touchClip(clipHash(url));               // 命中也算使用，刷新"最后使用时间"
    return await hit.arrayBuffer();
  } catch (e) { return null; }
}
const pendingBuf = new Map();                  // in-flight 去重：同一片段并发请求只发一次
async function getBuf(h) {
  if (memCache.has(h)) return memCache.get(h);
  if (pendingBuf.has(h)) return pendingBuf.get(h);      // 复用正在进行的请求（实测未去重时同一文件重复下载 4~11 次）
  const job = (async () => {
    const url = clipUrl(h);
    let b = await cacheGet(url);              // 已有缓存直接用，不再联网
    if (!b) {
      // 超时保护：地铁弱网下请求会挂住不返回，没有超时的话 fill 会永久阻塞、界面零提示
      const ctl = new AbortController();
      const tm = setTimeout(() => ctl.abort(), 10000);
      try {
        const r = await fetch(url, { signal: ctl.signal });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        b = await r.arrayBuffer();
        cachePut(url, b);
      } finally { clearTimeout(tm); }
    }
    if (silenceSet.has(h)) memCache.set(h, b);
    return b;
  })();
  pendingBuf.set(h, job);
  try { return await job; } finally { pendingBuf.delete(h); }
}
function silEntry(ms) { const v = (M && M.silence || {})[ms]; return v && typeof v === 'object' ? v : { a: v, dur: (+ms) / 1000 }; }
function silence(ms) {
  const out = [];
  let left = ms;
  for (const u of [1000, 500, 250]) while (left >= u - 1) { out.push(silEntry(u).a); left -= u; }
  return out;
}
function silDur(h) {                    // 用清单里静音片段的实际时长（mp3 编码会加帧填充）
  const sil = (M && M.silence) || {};
  for (const k in sil) if (silEntry(k).a === h) return silEntry(k).dur;
  return 0;
}
/* ---------- 播放序列：三类片段（单词发音 / 逐字母拼读 / 例句）按「播放结构」预设排成；
   改结构只改这里，不用重下音频 ---------- */
// 播放结构预设（2026-12-22 用户要方案 A：设置面板可切换）。w=单词×N、s=拼读、e=例句。
// std 先后两次调整：先去掉「第二次拼读后的那组单词」，再去掉第二次拼读本身
// （用户 2026-12-22 明确要求）→ 单词 → 拼读 → 单词 → 例句。
const STRUCTS = {
  std:  { seq: ['w', 's', 'w', 'e'],      label: '标准', desc: '单词 → 拼读 → 单词 → 例句' },
  lite: { seq: ['w', 's', 'e'],            label: '精简', desc: '单词 → 拼读 → 例句' },
  we:   { seq: ['w', 'e'],                 label: '单词+例句', desc: '单词 → 例句' },
  word: { seq: ['w'],                      label: '只听单词', desc: '只读单词' },
};
function structOf() { return STRUCTS[S.struct] ? S.struct : 'std'; }
function paintStructDesc() {          // 设置面板里显示当前结构的具体顺序
  const el = document.getElementById('structp');
  if (el) el.textContent = STRUCTS[structOf()].desc;
}
function playRule() {
  const P = (M && M.play) || {};
  return {
    reps: Math.max(1, Number(S.reps || P.reps || 3)),
    stepGap: Number(P.step_gap_ms || 750),
    // 词间停顿：完全由设置面板的档位决定（已去掉「按清单」—— Mac 端的 word_gap_ms 不再参与，
    // 避免「同一个停顿两处配置」）。默认 1.5 秒。
    wordGap: Number(S.gap || 1500),
  };
}
function planUnits(id) {            // → { seq:[{h,dur}], steps:[[秒, 单元名]], total }
  const w = M && M.words[id];
  if (!w || !w.parts || !w.parts.word) return null;
  const R = playRule(), P = w.parts;
  const seq = [], steps = [];
  let t = 0, n = 0, u = -1;
  const sil = ms => { for (const h of silence(ms)) { const d = silDur(h); seq.push({ h, dur: d, u }); t += d; } };
  const clip = c => { seq.push({ h: c.a, dur: c.dur, u }); t += c.dur; };
  const begin = label => { steps.push([+t.toFixed(3), label]); u = steps.length - 1; };
  // 词的第一个单元前不加 stepGap —— 它前面已经是 wordGap（词间停顿）了。
  // 这样参数语义干净：stepGap 只管「同一词内单元之间」，wordGap 只管「词与词之间」，不再叠加。
  const words = first => { for (let i = 0; i < R.reps; i++) { n++; begin('单词'); if (!(first && i === 0)) sil(R.stepGap); clip(P.word); } };
  // 按「播放结构」预设逐单元排；某类片段缺失（如没有拼读）就跳过该单元。
  // 间隔：词内单元之间 = stepGap；词与词之间 = wordGap（唯一，不叠加）
  const exPart = P.ex_slow || P.ex;          // 清单只存慢速一份；老清单可能还有 ex，兜底用它
  const groups = STRUCTS[structOf()].seq;
  groups.forEach((kind, gi) => {
    if (kind === 'w') { words(gi === 0); return; }
    if (kind === 's') { if (P.spell) { begin('逐字母拼读'); sil(R.stepGap); clip(P.spell); } return; }
    if (kind === 'e') { if (exPart) { begin('例句'); sil(R.stepGap); clip(exPart); } }
  });
  sil(R.wordGap);                       // 词间停顿：唯一的词与词之间的静音，精确等于 wordGap（不单独成单元、不进进度条）
  return { seq, steps, total: +t.toFixed(3) };
}
const BATCH = 3;                      // 每次把 3 个词合并成一个音频：词与词之间不换源，播放不中断
async function buildBatch(ids, posv) {      // → { blob, marks:[{id,pos,start,reveal,end,steps}], ids }
  const parts = [], marks = [];
  let t = 0;
  const list = Array.isArray(ids) ? ids : ids.ids;
  const pv = Array.isArray(ids) ? (posv || []) : (ids.pos || []);
  for (let k = 0; k < list.length; k++) {
    const id = list[k];
    const plan = planUnits(id);
    if (!plan) continue;
    const bufs = await Promise.all(plan.seq.map(x => getBuf(x.h)));
    const start = t;
    parts.push(...bufs);
    t += plan.total;
    const revealStep = plan.steps.find(s => !/^单词/.test(s[1]));        // 单词全部听完才显示（先听后看）
    marks.push({ id, pos: pv[k] != null ? pv[k] : -1, start: +start.toFixed(3), reveal: start + (revealStep ? revealStep[0] : 0), end: +t.toFixed(3), total: plan.total, steps: plan.steps });
  }
  if (!parts.length) return null;
  return { blob: new Blob(parts, { type: 'audio/mpeg' }), marks, ids: marks.map(m => m.id) };
}
/* 声明时间轴（各片段 dur 累加）与浏览器实际播放时长有偏差（拼接 mp3 每段会多出填充），
   这里按「实际时长 / 声明时长」做比例校准，让进度、高亮、跳转都对齐真实播放位置。 */
function curMark(t) {                   // 当前时间落在哪个词上（marks 用浏览器真实缓冲时间）
  const ms = E.marks;
  for (let i = ms.length - 1; i >= 0; i--) if (ms[i].start <= t + 0.05) return ms[i];
  return ms[0] || null;
}
function nowMark() { return curMark(audio.currentTime); }
function unitAt(mk, t) {                // 当前时间落在词内第几个单元
  if (!mk || !mk.steps || !mk.steps.length) return null;
  if (mk.segs && mk.segs.length) {       // 主引擎（MSE）：按片段真实时间，精确
    let cur = mk.segs[0];
    for (const sg of mk.segs) { if (sg.s <= t + 0.02) cur = sg; else break; }
    return { steps: mk.steps, si: cur.u };
  }
  // 回退引擎（浏览器不支持 MediaSource）：按「实际 / 声明时长」比例映射到声明时间轴
  const real = mk.end - mk.start;
  const rel = (real > 0 && mk.total) ? (t - mk.start) / real * mk.total : (t - mk.start);
  let si = 0;
  for (let i = 0; i < mk.steps.length; i++) if (mk.steps[i][0] <= rel + 0.03) si = i;
  return { steps: mk.steps, si };
}
function unitStart(mk, u) {             // 某个单元的起点
  if (!mk) return 0;
  if (mk.segs && mk.segs.length) { const sg = mk.segs.find(x => x.u === u); if (sg) return sg.s; }
  const real = mk.end - mk.start;
  return (real > 0 && mk.total) ? mk.start + mk.steps[u][0] / mk.total * real : mk.start + mk.steps[u][0];
}
function wordHashes(w) {
  const hs = [];
  if (w && w.parts) for (const k in w.parts) hs.push(w.parts[k].a);
  return hs;
}

/* ---------- 播放引擎：每个词按序列合并成一个音频再播（整词就绪 → 后台/锁屏播放稳定） ---------- */
const blobEngine = {
  gen: 0, marks: [], started: false, ended: false, url: null, batchIds: [], nextBatch: null, prefetching: false, switching: false,
  batchFrom(id, fromPos) {                       // → { ids, pos }：pos 与 ids 一一对应（重复词靠它区分）
    const L = lists.get(curKey), seq = seqOf(L);
    let pos = fromPos != null ? fromPos
      : (L && L.pendingPos != null && seq[L.pendingPos] === id) ? L.pendingPos
      : seq.indexOf(id);
    if (pos < 0) pos = 0;
    const ids = [id], posv = [pos];
    let cur = id;
    for (let i = 1; i < BATCH; i++) {
      const n = nextOf(cur, pos); if (!n) break;
      ids.push(n); pos = L.pendingPos; posv.push(pos); cur = n;
    }
    return { ids, pos: posv };
  },
  async start(id, autoplay = true) {
    if (!id) return;
    const gen = ++this.gen;
    this.started = true; this.ended = false; this.loading = true;
    sessionOrder = seqOf(lists.get(curKey));
    let b = (this.nextBatch && this.nextBatch.ids[0] === id) ? this.nextBatch : null;
    if (!b) { try { b = await buildBatch(this.batchFrom(id)); } catch (e) { b = null; } }
    if (gen !== this.gen) { this.loading = false; return; }
    if (!b) { this.loading = false; status('这些词的音频还没下载到手机', true); return; }
    this.setBatch(b);
    audio.playbackRate = S.rate;
    if (autoplay) {
      // 只有 NotAllowedError 才是真的被浏览器拦截；AbortError 是「被新的 load 打断」，音频随后会正常播，
      // 原来把它也报成「自动播放被拦截」会留下永不清理的提示，用户照着再点一次反而把正在播的音频关掉。
      try { await audio.play(); status(''); }
      catch (e) { if (e && e.name === 'NotAllowedError') status('浏览器拦截了自动播放，请点一下播放继续'); }
    }
    this.fill();
  },
  setBatch(b) {
    this.switching = true;                          // 换源会触发一次假 pause，忽略它
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(b.blob);
    audio.src = this.url;
    this.marks = b.marks;
    this.batchIds = b.ids;
    this.nextBatch = null;
    setTimeout(() => { this.switching = false; }, 300);
  },
  async fill() {                                    // 预取下一批并预先合并好
    if (this.prefetching || !this.started || !this.batchIds.length) return;
    this.prefetching = true;
    try {
      const lastM = this.marks[this.marks.length - 1];
      const nid = lastM ? nextOf(lastM.id, lastM.pos) : null;
      if (nid) { const Lp = lists.get(curKey); const b = await buildBatch(this.batchFrom(nid, Lp ? Lp.pendingPos : null)); if (b) this.nextBatch = b; }
    } catch (e) { /* 下次再试 */ } finally { this.prefetching = false; }
  },
  end() { const ms = this.marks; return ms.length ? ms[ms.length - 1].end : 0; },
  start0() { return 0; },
  markIndexAt(t) { const ms = this.marks; for (let i = ms.length - 1; i >= 0; i--) if (ms[i].start <= t + 0.05) return i; return ms.length ? 0 : -1; },
  onEnded() {                                       // 整批播完 → 换下一批
    const last = this.marks[this.marks.length - 1];
    const nid = last ? nextOf(last.id, last.pos) : null;
    if (!nid) { this.ended = true; setPlaying(false); return; }
    setCurrent(nid, null, true);                     // 强制切：重复词的相邻两次 id 相同
    this.start(nid, true);
  },
  stop() {
    this.gen++; this.started = false; this.marks = []; this.nextBatch = null; this.batchIds = [];
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    // 原来 stop() 不 revoke：切分档时整个 batch 的 Blob（约 3 个词、90 秒 mp3）悬在内存里直到下次 setBatch。
    // iOS Safari 上 MediaSource 不支持 audio/mpeg，会落到这条路径。
    if (this.url) { try { URL.revokeObjectURL(this.url); } catch (e) {} this.url = null; }
  },
};
/* ---------- 主引擎：MediaSource 连续追加，全程不换音频源 → 不会因换源被拦截，跨词自动播、后台不断 ---------- */
const mseEngine = {
  gen: 0, ms: null, sb: null, marks: [], nextId: null, ended: false, filling: false, started: false,
  async start(id, autoplay = true) {
    if (!id) return;
    const gen = ++this.gen;
    this.started = true; this.ended = false; this.loading = true;      // 构建期间不让旧的 timeupdate 抢切词
    this.marks = []; this.nextId = id; this.sb = null;
    { const L = lists.get(curKey), seq = seqOf(L);      // fillPos：当前 id 在 seq 的位置，重复词靠它推进
      // 优先用 L.curPos（setCurrent 刚设好）；pendingPos 可能已被消费，退回 indexOf 会跳回第一次出现
      this.fillPos = (L && L.curPos >= 0 && seq[L.curPos] === id) ? L.curPos
        : (L && L.pendingPos != null && seq[L.pendingPos] === id) ? L.pendingPos : seq.indexOf(id); }
    sessionOrder = seqOf(lists.get(curKey));
    const ms = new MediaSource();
    this.ms = ms;
    const url = URL.createObjectURL(ms);
    audio.src = url;
    await new Promise(res => ms.addEventListener('sourceopen', res, { once: true }));
    URL.revokeObjectURL(url);
    if (gen !== this.gen) { this.loading = false; return; }
    this.sb = ms.addSourceBuffer('audio/mpeg');
    this.sb.mode = 'sequence';
    // 试过改成 fill(gen, 1.5)（只填第一个片段就播）—— 限速 60ms 实测起播无差别
    // （113-123ms vs 114-123ms）：MSE 的 appendBuffer 本来就是流式的，play() 不等缓冲填满。
    // 无收益且缓冲更少有卡顿风险，保留 8 秒。
    await this.fill(gen, 8);
    this.loading = false;
    if (gen !== this.gen) return;
    audio.playbackRate = S.rate;
    if (autoplay) {
      // 只有 NotAllowedError 才是真的被浏览器拦截；AbortError 是「被新的 load 打断」，音频随后会正常播，
      // 原来把它也报成「自动播放被拦截」会留下永不清理的提示，用户照着再点一次反而把正在播的音频关掉。
      try { await audio.play(); status(''); }
      catch (e) { if (e && e.name === 'NotAllowedError') status('浏览器拦截了自动播放，请点一下播放继续'); }
    }
    this.fill(gen);
  },
  end() { const b = this.sb && this.sb.buffered; return b && b.length ? b.end(b.length - 1) : 0; },
  start0() { const b = this.sb && this.sb.buffered; return b && b.length ? b.start(0) : 0; },
  op(fn) {
    const sb = this.sb;
    return new Promise((res, rej) => {
      const off = () => { sb.removeEventListener('updateend', ok); sb.removeEventListener('error', er); };
      const ok = () => { off(); res(); };
      const er = () => { off(); rej(new Error('SourceBuffer error')); };
      sb.addEventListener('updateend', ok);
      sb.addEventListener('error', er);
      try { fn(sb); } catch (e) { off(); rej(e); }
    });
  },
  async fill(gen = this.gen, target = 180) {       // 缓冲目标 180 秒：后台定时器被节流也够用
    if (this.filling || !this.sb || gen !== this.gen) return;
    this.filling = true;
    let fails = 0;
    try {
      while (gen === this.gen && !this.ended && this.end() - audio.currentTime < target) {
        const id = this.nextId;
        if (id == null) {
          if (this.ms.readyState === 'open') this.ms.endOfStream();
          this.ended = true;
          break;
        }
        const plan = planUnits(id);
        let bufs = null;
        if (plan) { try { bufs = await Promise.all(plan.seq.map(x => getBuf(x.h))); } catch (e) { bufs = null; } }
        if (gen !== this.gen) return;
        if (!bufs) {                                          // 取不到的词跳过
          // 连续 3 次失败就停：否则 this.end() 永远是 0、循环条件恒真，会绕回列表开头无限重试
          if (++fails >= 3) { this.netFail = true; this.netFailStreak = (this.netFailStreak || 0) + 1; break; }
          this.nextId = nextOf(id, this.fillPos); this.fillPos = (lists.get(curKey) || {}).pendingPos; continue;
        }
        fails = 0; this.netFailStreak = 0;
        const segs = [];                                       // 逐片段记录浏览器真实的起止时间
        for (let i = 0; i < plan.seq.length; i++) {
          const s = this.end();
          await this.op(sb => sb.appendBuffer(bufs[i]));
          segs.push({ s, e: this.end(), u: plan.seq[i].u });
        }
        const start = segs[0].s, end = segs[segs.length - 1].e;
        const revealSeg = segs.find(x => plan.steps[x.u] && !/^单词/.test(plan.steps[x.u][1]));
        this.marks.push({ id, pos: this.fillPos, start, end, total: plan.total, steps: plan.steps, segs,
                          reveal: revealSeg ? revealSeg.s : start });
        this.nextId = nextOf(id, this.fillPos); this.fillPos = (lists.get(curKey) || {}).pendingPos;
      }
      const t = audio.currentTime;
      if (gen === this.gen && t - this.start0() > 400) {         // 清掉播过的缓冲
        await this.op(sb => sb.remove(0, t - 150));
        this.marks = this.marks.filter(m => m.end > t - 150);
      }
    } catch (e) { console.warn('fill', e); }
    finally {
      this.filling = false;
      if (this.netFail) {
        this.netFail = false;
        // 原来只写 status，播放键仍是暂停图标、readyState 0 —— 用户在地铁里会以为耳机坏了
        try { setPlaying(false); } catch (e) {}
        status('网络太慢，暂时拉不到音频', true);
        audioErr = true; showAudioErr();
      }
    }
  },
  markIndexAt(t) { const ms = this.marks; for (let i = ms.length - 1; i >= 0; i--) if (ms[i].start <= t + 0.05) return i; return ms.length ? 0 : -1; },
  onEnded() { this.ended = true; setPlaying(false); },          // 整条流播完
  stop() {
    this.gen++; this.started = false; this.marks = [];
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  },
};
const MSE_OK = !!(window.MediaSource && MediaSource.isTypeSupported('audio/mpeg'));
const E = MSE_OK ? mseEngine : blobEngine;



/* ---------- 播放控制 ---------- */
function setPlaying(p) {
  $('play').classList.toggle('on', p);
  if ('mediaSession' in navigator && S.msCard !== false) navigator.mediaSession.playbackState = p ? 'playing' : 'paused';
  store.set('playing', !!p);          // 记住播放状态：下次打开/刷新时按它决定播不播
}
function togglePlay() {
  if (!M || !curId) return;
  // 音频拉取失败态：点播放键应该直接重试，而不是先 pause 一下（原来第 1 次只 pause、无反应）
  if (audioErr) { audioErr = false; hideLoadErr(); return E.start(curId); }
  if (!E.started) return E.start(curId);
  if (audio.paused) {
    if (E.ended) return E.start(curId);
    audio.play().catch(() => E.start(curId)).then(() => { if (audioErr) { audioErr = false; hideLoadErr(); } });
  } else audio.pause();
}
function playFrom(id, li) {
  if (!id) return;
  setCurrent(id, li);
  E.start(id);
}
/* 点列表里的词：同一个词反复点，依次切到它的第 1、2、3… 遍，播完最后一遍回到第 1 遍。
   强化档的词在播放序列里出现多次（竖条数 = 遍数）；其它档只出现 1 次，行为与原来一致。
   当前播的不是这个词时（从别的词点过来）→ 从第 1 遍开始。 */
function cycleFrom(id) {
  if (!id) return;
  const L = lists.get(curKey);
  const seq = seqOf(L);
  const arr = (L && L.occ && L.occ.get(id)) || [];
  const pos = arr.length ? arr : [seq.indexOf(id)];
  if (!pos.length || pos[0] < 0) { playFrom(id); return; }

  let next;
  if (curId === id) {                                  // 注意：curId 是全局变量，不是 L 的属性
    // 点的是**当前词**：循环到它的下一遍（播完最后一遍回到第 1 遍）
    const k = pos.indexOf(L.curPos);
    next = k < 0 ? 0 : (k + 1) % pos.length;
  } else {
    // 切到**别的词**：继承当前轮次 —— 现在播 A 的第 3 轮就切到 B 的第 3 轮；
    // B 没有那么多轮就降到它能支持的最高轮（只有 1 遍的词自然就是第 1 轮）。
    const curArr = (curId && L.occ && L.occ.get(curId)) || [];
    const curRound = curArr.indexOf(L.curPos) + 1;      // 当前第几轮；0 = 不在 occ 里（未播放/刚切档）
    next = curRound > 0 ? Math.min(pos.length - 1, curRound - 1) : 0;
  }
  L.pendingPos = pos[next];
  setCurrent(id, null, true);              // force：同一个 id 的不同出现也要切
  // 3 遍音频内容完全相同，光靠 4px 竖条看不出切了 —— 状态栏播报，读屏也会念
  status('第 ' + (next + 1) + '/' + pos.length + ' 遍');
  E.start(id);
}
function jump(dir) {                        // 上一首/下一首：直接切到上一个/下一个单词
  if (!M || !curId) return;
  playFrom(dir > 0 ? (nextOf(curId) || seqOf(lists.get(curKey))[0]) : prevOf(curId));   // 不要把 dir 当成列表项传下去
}
function setCurrent(id, li, force) {
  if (!id) return;
  const L = lists.get(curKey);
  const seq = seqOf(L);
  let pos = -1;
  if (L) {
    pos = (L.pendingPos != null && seq[L.pendingPos] === id) ? L.pendingPos : seq.indexOf(id);
    // 强化档里同一个词会出现多次：id 相同但 seq 位置不同，这种情况必须切，不能按 id 早退
    if (id === curId && pos === L.curPos && !force) { L.pendingPos = null; return; }
    L.curPos = pos; L.pendingPos = null;
  }
  curId = id;
  manualReveal = false;
  savePos(curKey, id, pos);
  // 自动切词（播放中播到下一个词）才播「下面的卡弹上来」动效；
  // 手动切词（滑动/按钮/双击）保持直接到位，不抖。
  const autoSwap = E.started && !audio.paused;
  renderNow();
  renderUnits();
  showUnit(0);                 // 切词：从新单词的第一个单元开始，进度立即归位
  if (autoSwap) {              // 重新触发 CSS 动画：先摘 class、强制回流、再加上
    const n = $('now');
    if (n) { n.classList.remove('swap'); void n.offsetWidth; n.classList.add('swap'); }
  }
  highlight(autoScroll, li);
  updateMediaSession(true);   // 切词：系统进度条（灵动岛/锁屏）回到当前词开头
  prefetchAhead();
}
/* ---------- 列表自动滚动：播到哪个词就把它露出来；手动拖过列表就停，切回前台时恢复 ---------- */
let autoScroll = true, userScrollIntent = false, pullActive = false;
(function () {
  const listEl = $('listwrap');          // 滚动容器（分档标签吸顶在它顶部）
  if (!listEl) return;
  listEl.addEventListener('wheel', () => { userScrollIntent = true; cancelGlide(); }, { passive: true });
  listEl.addEventListener('touchmove', () => { if (!pullActive) { userScrollIntent = true; cancelGlide(); } }, { passive: true });   // 下拉刷新手势不算手动滚列表
  listEl.addEventListener('scroll', () => {
    if (userScrollIntent) { autoScroll = false; userScrollIntent = false; }   // 用户手动滚过 → 停止自动滚动
  }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) updateMediaSession();   // 切后台前刷新媒体元数据，灵动岛/通知栏卡片更容易保持
    else { autoScroll = true; userScrollIntent = false; highlight(true); }   // 回到前台：恢复并定位当前词
  });
})();

/* ---------- 词内单元进度（每词的 steps：[[秒, 单元名], …]） ---------- */
/* 把连续同类型的单元合并成一张卡片（单词×3 只占一张），点击卡片跳到该组起点；
   下方文字仍精确到"第几个单元"。 */
let lastUnit = -1, lastUnitWord = null;
/* 把单元按语义分组成段：连续同名单元合并成一段，「词间停顿」并入它前面那段。
   例：单词×3 / 中文解释 / 单词×3 / 逐字母拼读 / 单词×3 + 词间停顿 → 5 段 */
function unitGroups(steps) {
  const gs = [];
  (steps || []).forEach((s, i) => {
    const name = s[1], last = gs[gs.length - 1];
    if (last && (last.name === name || name === '词间停顿')) last.idx.push(i);
    else gs.push({ name, idx: [i] });
  });
  return gs;
}
// 重建 DOM 前记住焦点所在的 key，重建后按 key 找回 —— 否则播放中切词会把键盘焦点销毁、掉回 body
function keepFocus(container, keyOf, find, rebuild) {
  const act = document.activeElement;
  const key = (act && container && container.contains(act)) ? keyOf(act) : null;
  rebuild();
  if (key == null) return;
  const el = find(key);
  if (el) { try { el.focus(); } catch (e) {} }
}
function renderUnits() {
  const ul = $('units');
  if (!ul) return;
  const plan = curId ? planUnits(curId) : null;
  const steps = (plan && plan.steps) || [];
  const gs = unitGroups(steps);
  // 组宽按该组实际时长分配（进度条长度反映时间比例）；组内按单元一格一格点亮
  const total = plan ? plan.total : 0;
  keepFocus(ul, a => a.getAttribute('data-u'), k => ul.querySelector('[data-u="' + k + '"]'), () => {
    ul.innerHTML = gs.map((g, i) => {
      const from = steps[g.idx[0]][0];
      const to = i + 1 < gs.length ? steps[gs[i + 1].idx[0]][0] : total;
      const dur = Math.max(0.1, to - from);
      // aria-label 带序号：原来 11 个单元里 6 个的名字都是「跳到 单词」，读屏分不清第几个
      // flex 的 shrink 必须是 0：组被压缩到小于内容最小宽度时（两个 24px span + 2px gap 需要 50px，
      // 而按时长比例可能只分到 44px），span 会溢出到下一个组的位置，视觉上「第二次读单词」和后面的
      // 拼读连成一片。shrink:0 后超出部分走 #units 的横向滚动。
      return '<div class="grp" style="flex:' + dur.toFixed(2) + ' 0 0%;--n:' + g.idx.length + '">' +
        g.idx.map((u, n) => '<span role="button" tabindex="-1" data-u="' + u + '" title="' + esc(steps[u][1]) +
          '" aria-label="跳到 ' + esc(unitLabel(steps, u)) + '（第 ' + (n + 1) + '/' + g.idx.length + ' 格）"></span>').join('') +
        '</div>';
    }).join('');
    // roving tabindex：整个进度条只有 1 个 Tab 停靠点（原来 11 个，键盘用户要按 11 次才到播放控件）
    const first = ul.querySelector('span[data-u]');
    if (first) first.setAttribute('tabindex', '0');
  });
  lastUnit = -1;
  lastUnitWord = curId;
  updateProg();            // 刚重建，立即刷新高亮，避免切词瞬间没有高亮
}
function jumpUnit(seg) {
  const mk = nowMark();
  if (!mk || !mk.steps) return;
  audio.currentTime = unitStart(mk, Number(seg.dataset.u)) + 0.02;   // 只跳转，不改变播放/暂停状态
  updateProg();
}
$('units').onclick = e => {
  const seg = e.target.closest('span[data-u]');
  if (seg) jumpUnit(seg);
};
$('units').onkeydown = e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const seg = e.target.closest('span[data-u]');
  if (!seg) return;
  e.preventDefault();
  jumpUnit(seg);
};
let progBusy = false;                   // 防重入：renderUnits 末尾会调 updateProg，updateProg 又可能调 renderUnits
function updateProg() {
  if (progBusy) return;
  progBusy = true;
  try { updateProgInner(); } finally { progBusy = false; }
}
function unitLabel(steps, si) {          // 文字：同名单元成组写「第 n/N 遍」，单独单元只写单元名
  const gs = unitGroups(steps);
  let g = 0;
  for (let i = 0; i < gs.length; i++) if (si >= gs[i].idx[0]) g = i;
  const G = gs[g];
  if (!G) return '';
  const curName = steps[si][1];
  const same = G.idx.filter(i => steps[i][1] === curName);     // 只数同名单元：「词间停顿」并进组里但不算遍数
  const n = same.length, doneIn = same.indexOf(si);
  return (n > 1 && curName === G.name) ? (G.name + ' · 第 ' + (doneIn + 1) + '/' + n + ' 遍') : curName;
}
function updateProgInner() {
  const ul = $('units'), txt = $('progt');
  if (!ul || !txt) return;
  const mk = nowMark();
  const s = mk ? unitAt(mk, audio.currentTime) : null;
  if (!s) { txt.textContent = ''; return; }
  if (lastUnitWord !== mk.id) renderUnits();
  if (s.si === lastUnit) return;                         // 单元没变就不动 DOM
  const kids = ul.querySelectorAll('span[data-u]');
  for (let i = 0; i < kids.length; i++) {
    const u = Number(kids[i].dataset.u);
    kids[i].classList.toggle('on', u === s.si);
    kids[i].classList.toggle('done', u < s.si);
  }
  txt.textContent = unitLabel(s.steps, s.si);
  lastUnit = s.si;
}
audio.addEventListener('timeupdate', () => {
  if (!E.started || E.loading) return;          // 正在构建新音频：旧的进度事件不算数
  const m = nowMark();
  if (!m) return;
  // 强化档里同一个词会出现多次：id 相同但 seq 位置不同，必须按位置判断并强制切
  const Lm = lists.get(curKey);
  if (m.id !== curId || (m.pos != null && m.pos !== Lm.curPos)) {
    if (m.pos != null) Lm.pendingPos = m.pos;
    setCurrent(m.id, null, true);
  }
  updateProg();
  if (S.hide && m) setBlind(audio.currentTime < m.reveal - 0.05 && !manualReveal);
  if (Date.now() - lastPosT > 4000) pushPosition();          // 定期把系统进度条校回真实位置，避免漂移
  if (sleepAt && Date.now() >= sleepAt) { audio.pause(); sleepAt = 0; renderSleep(); status('定时关闭已生效'); }
});
// 进度条方向键导航（配合 roving tabindex）：左右键在单元间移动焦点，Enter/空格跳转
$('units').onkeydown = e => {
  const sp = e.target.closest && e.target.closest('span[data-u]');
  if (!sp) return;
  const all = [...$('units').querySelectorAll('span[data-u]')];
  const i = all.indexOf(sp);
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    const t = all[e.key === 'ArrowRight' ? Math.min(all.length - 1, i + 1) : Math.max(0, i - 1)];
    if (t) {
      all.forEach(x => x.setAttribute('tabindex', '-1'));
      t.setAttribute('tabindex', '0');
      try { t.focus(); } catch (x) {}
    }
  }
};
audio.addEventListener('waiting', () => E.fill());
/* 暂停后重新播放：从当前小单元的起点重新开始（不在单元中间续播） */
let resumeAt = null;
audio.addEventListener('play', () => {
  setPlaying(true);
  updateMediaSession();          // 每次开播都刷新元数据，触发系统媒体卡片
  if (resumeAt != null) {
    const mk = nowMark();
    if (mk && audio.currentTime > resumeAt + 0.15) audio.currentTime = resumeAt;   // 从当前小单元起点重新开始
    resumeAt = null;
  }
});
audio.addEventListener('pause', () => {
  if (E.switching) return;                          // 换音频源造成的假暂停，不算用户暂停
  setPlaying(false);
  const mk = nowMark();
  const s = mk ? unitAt(mk, audio.currentTime) : null;
  resumeAt = s ? unitStart(mk, s.si) : null;
});
audio.addEventListener('seeked', () => { resumeAt = null; });
audio.addEventListener('ended', () => { if (E.started) E.onEnded(); });
// 后台兜底：定时器被节流也能预取下一词。连续失败 3 次后不再密集重试（等用户点重试或网络恢复），
// 否则地铁里 15 秒仍会发 79 个请求。
setInterval(() => { if (E.started && !audio.paused && (E.netFailStreak || 0) < 3) E.fill(); }, 4000);

/* ---------- 锁屏 / 耳机按键 ---------- */
let lastPosT = 0;
function setPosState(dur, pos) {          // 只上报进度：时长与位置都用「当前这个词」的真实时间轴
  try {
    if (!(dur > 0) || !isFinite(dur)) return;
    navigator.mediaSession.setPositionState({
      duration: dur,
      playbackRate: audio.playbackRate || 1,
      position: Math.max(0, Math.min(pos, dur)),
    });
    lastPosT = Date.now();
  } catch (e) {}
}
function pushPosition() {                 // 用真实播放位置校正系统进度条（不动元数据，避免卡片闪烁）
  if (!('mediaSession' in navigator) || S.msCard === false || !M || !curId) return;
  const mk = nowMark();
  if (mk && mk.end > mk.start) setPosState(mk.end - mk.start, audio.currentTime - mk.start);
}
function updateMediaSession(reset) {      // reset=true：切词后把系统进度条拉回当前词的开头
  if (!('mediaSession' in navigator) || S.msCard === false || !M || !curId || !M.words[curId]) return;
  const w = M.words[curId];
  const L = lists.get(curKey);
  const i = L && L.index.get(curId);
  const hidden = $('now').classList.contains('hidden');
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: hidden ? '（先听，猜是哪个词）' : w.w,
      artist: (L ? L.name : '') + ' · ' + (i == null ? '-' : i + 1) + '/' + (L ? L.ids.length : 0),
      album: 'Anki 听词',
      artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
  } catch (e) {}
  if (reset) {                            // 音频还没跳到新词：按新词时长把进度直接归零
    const pl = planUnits(curId);
    setPosState((pl && pl.total) || audio.duration || 0, 0);
  } else pushPosition();
}
/* 媒体会话开关：关掉后不注册任何 MediaSession，灵动岛/锁屏不再出现本应用的播放卡片
   （小米浏览器从灵动岛点开会打开空白页，关掉可从源头避免这个坏入口）；后台播放不受影响，耳机按键失效 */
function bindMediaKeys(on) {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const set = (a, f) => { try { ms.setActionHandler(a, f); } catch (e) {} };
  if (!on) {
    ['play', 'pause', 'stop', 'previoustrack', 'nexttrack'].forEach(a => set(a, null));
    try { ms.metadata = null; } catch (e) {}
    return;
  }
  set('play', () => (E.started ? audio.play().catch(() => E.start(curId)) : togglePlay()));
  set('pause', () => audio.pause());
  set('stop', () => audio.pause());
  set('previoustrack', () => jump(-1));
  set('nexttrack', () => jump(1));
  set('seekbackward', null);
  set('seekforward', null);
  updateMediaSession();
}
bindMediaKeys(S.msCard !== false);

/* ---------- 预下载 ---------- */
const requested = new Set();
let prefetching = false;
/* 按片段哈希预取：先查缓存，命中就不再联网（getBuf 内部已处理） */
async function prefetchHashes(hs, onProgress) {
  const todo = hs.filter(h => !requested.has(h));
  let done = hs.length - todo.length, fail = 0, k = 0;
  const worker = async () => {
    while (k < todo.length) {
      const h = todo[k++];
      try { await getBuf(h); requested.add(h); } catch (e) { fail++; }
      done++;
      if (onProgress && done % 20 === 0) onProgress(done, hs.length, fail);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (onProgress) onProgress(done, hs.length, fail);
  return fail;
}
/* 清单更新后：只补拉「还没缓存」的片段（新增/变化的词），已有词不重复下载，不受当前位置影响 */
async function prefetchList(ids, onProgress) {
  const hs = [];
  for (const id of ids) { const w = M.words[id]; if (w) hs.push(...wordHashes(w)); }
  return prefetchHashes(hs, onProgress);
}
const PREFETCH_AHEAD = 3;          // 只提前 3 个词；播到哪下哪，不主动拉全表
async function prefetchAhead() {
  if (prefetching || !M) return;
  const L = lists.get(curKey);
  if (!L) return;
  const i = L.index.get(curId) || 0;
  prefetching = true;
  try { await prefetchList(L.ids.slice(i, i + PREFETCH_AHEAD + 1)); } finally { prefetching = false; }
}

/* ---------- 清单 ---------- */
function applyManifest(m) {
  M = m;
  silenceSet.clear();
  const sil = m.silence || {};
  Object.keys(sil).forEach(k => { const v = sil[k]; const h = v && typeof v === 'object' ? v.a : v; if (h) silenceSet.add(h); });
  lists.clear();
  pruneClips();
  for (const l of m.lists) {
    const index = new Map();
    l.ids.forEach((id, i) => index.set(id, i));
    // occ：词 id → 它在播放序列里出现的所有位置。强化档的词会重复，用它算「现在是第几遍」。
    const occ = new Map();
    (l.seq || l.ids).forEach((id, i) => { if (!occ.has(id)) occ.set(id, []); occ.get(id).push(i); });
    lists.set(l.key, Object.assign({}, l, { index, curPos: -1, pendingPos: null, occ }));
  }
  if (!lists.has(curKey)) curKey = 'all';
  const wasPlaying = E.started && !audio.paused;
  const prevId = curId;
  if (!E.started || !curId || !m.words[curId]) curId = locateIn(curKey);
  renderAll();
  renderUnits();          // 不播放时也要把单元卡片画出来
  requested.clear();      // 清单变了，重新判断哪些片段还没缓存（不主动补拉，播到再下）
  if (E.started) {
    sessionOrder = seqOf(lists.get(curKey));
    if (prevId && curId !== prevId) {
      // 原来在播的词在新列表里被删了 → 从它后面第一个还在的词继续播
      setCurrent(curId);
      E.start(curId, wasPlaying);
    } else {
      E.fill();                   // 当前词不变，继续按新列表顺序追加
    }
  }
}
let lastGenerated = null;
/* 视口兜底：个别 WebView 首帧把视口高度算成 0，dvh 塌陷成 0 会整屏空白 —— 这时用可见高度兜底。
   反过来，如果之前写死的内联高度比当前可见区域还高（窗口变小 / 地址栏展开），就清掉内联交回 CSS，
   否则底部播放区会被裁掉一半。 */
function fixViewport() {
  try {
    const app = $('app');
    if (!app) return false;
    const h = app.getBoundingClientRect().height, vh = window.innerHeight || 0;
    if (app.style.height && h > vh + 8) { app.style.height = ''; app.style.minHeight = ''; return false; }
    if (h < 120 && vh > 120) {
      app.style.height = vh + 'px';
      app.style.minHeight = vh + 'px';
      return true;
    }
  } catch (e) {}
  return false;
}
let bootTimer = 0;
function bootDone() {
  try {
    const b = $('boot');
    if (!b || b.dataset.done || bootTimer) return;
    fixViewport();
    const app = $('app');
    if (!app || app.getBoundingClientRect().height < 120) {
      bootTimer = setTimeout(() => { bootTimer = 0; bootDone(); }, 300);   // 布局没起来就留着启动层，别露出白屏
      return;
    }
    b.dataset.done = '1'; b.remove();
  } catch (e) { try { const b = $('boot'); if (b) b.remove(); } catch (x) {} }
}
let loadErr = '';                          // 加载失败原因（给卡片里的错误态用）
/* ---------- 词文件（v3 清单）：静态数据每词一个文件，清单只留动态字段 + 文件名 ----------
   2027-01-01 用户要求「只有新增的词才上传」：清单从 93.5KB 瘦到 10KB（压缩 29.4KB → 3.9KB）。
   文件名带内容哈希（<key sha1 前12位>-<内容哈希前6位>），内容变了 URL 就变，
   所以直接用 Cache API 缓存即可，不用自己判断新鲜度。 */
const WORD_CACHE = 'al-words-v1';
async function loadWordFiles(arr, onProgress) {
  const out = {};
  let cache = null;
  try { cache = await caches.open(WORD_CACHE); } catch (e) {}
  const queue = arr.slice();
  let done = 0;
  async function worker() {
    while (queue.length) {
      const x = queue.shift();
      const url = DATA + 'w/' + x.p + '.json';
      let data = null;
      if (cache) { try { const hit = await cache.match(url); if (hit) data = await hit.json(); } catch (e) {} }
      if (!data) {
        for (let t = 0; t < 3 && !data; t++) {
          try {
            const r = await fetch(url);
            if (!r.ok) throw new Error('HTTP ' + r.status);
            data = await r.json();
            if (cache) { try { await cache.put(url, new Response(JSON.stringify(data))); } catch (e) {} }
          } catch (e) { if (t === 2) data = { __err: String(e && e.message || e) }; }
        }
      }
      out[x.k] = data;
      done++;
      if (onProgress) onProgress(done, arr.length);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));   // 并发 6：弱网下比单文件慢，但总量只有几十 KB
  return out;
}
async function hydrateManifest(m, onProgress) {
  if (m.v !== 3 || !Array.isArray(m.words)) return m;    // 旧格式原样返回
  const statics = await loadWordFiles(m.words, onProgress);
  const keys = m.words.map(x => x.k);
  const words = {};
  m.words.forEach(x => {
    const st = statics[x.k] || {};
    // 词文件加载失败（弱网/离线且没缓存）：留一个最小对象，渲染不会崩，卡片显示词名
    words[x.k] = st.__err
      ? { w: x.k.split('|')[0], __err: st.__err, parts: {}, s: x.s, r: x.r, lp: x.lp }
      : Object.assign({}, st, { s: x.s, r: x.r, lp: x.lp });   // 动态字段以清单为准
  });
  const lists = (m.lists || []).map(l => {
    const ids = (l.ids || []).map(i => keys[i]).filter(Boolean);         // 序号 → key
    return l.seq ? Object.assign({}, l, { ids, seq: l.seq.map(i => keys[i]).filter(Boolean) })
                 : Object.assign({}, l, { ids });
  });
  return Object.assign({}, m, { words, lists });
}
async function loadManifest() {
  try {
    const r = await fetch(DATA + 'manifest.json', { cache: 'no-cache' });
    if (r.status === 404) {
      if (!M) { status('云端还没有列表：等 Mac 首次同步完成后再刷新', true); loadErr = '云端还没有列表'; showLoadErr(); }
      return 'empty';
    }
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const m0 = await r.json();
    if (m0.generated === lastGenerated) return 'same';   // 清单没变就不重读词文件
    const first = !M;
    lastGenerated = m0.generated;
    const m = await hydrateManifest(m0, (d, t) => { if (first) status('加载词卡 ' + d + '/' + t); });
    applyManifest(m);
    loadErr = ''; hideLoadErr();
    warmAudio();
    if (!Object.keys(m.words || {}).length) status('还没有单词：等 Mac 完成首次同步后，这里会自动出现', true);
    else if (!first) status('列表已更新，播放位置保持不变');
    else status('');                      // 首次加载成功：清掉「正在加载…」
    return 'updated';
  } catch (e) {
    // 通勤弱网是核心场景：失败必须在卡片里说清楚并给重试入口（原来只有底部一行 13px 灰字）
    if (!M) { status('读取列表失败：' + e.message, true); loadErr = '读取列表失败：' + e.message; showLoadErr(); }
    return 'fail';
  } finally {
    bootDone();
  }
}
function showLoadErr() {                  // 加载失败：卡片里显示原因 + 重试按钮
  const n = $('now'), m = $('errMsg');
  if (n) n.classList.add('err');
  if (m) m.textContent = loadErr || '读取列表失败';
}
function hideLoadErr() { const n = $('now'); if (n) n.classList.remove('err'); }
let audioErr = false;                       // 音频拉取失败（区别于清单加载失败）
function showAudioErr() {                   // 复用卡片的错误态：原因 + 重试
  const n = $('now'), m = $('errMsg');
  if (n) n.classList.add('err');
  if (m) m.textContent = '音频没拉到：网络太慢或这个片段还没缓存';
}

/* ---------- 界面 ---------- */
function fmtS(s) {
  if (s == null) return '';
  if (s < 1) return Math.max(1, Math.round(s * 24)) + ' 小时';
  if (s < 60) return (s < 10 ? s.toFixed(1) : Math.round(s)) + ' 天';
  return Math.round(s / 30) + ' 个月';
}
/* 分档切换：列表表头显示当前档，点右侧筛选图标从底部滑出面板选择 */
function renderTabs() {
  const l = lists.get(curKey);
  const title = $('lhTitle');
  if (title && l && !blindOn) title.textContent = l.name + ' · ' + l.ids.length + ' 词';
  const sl = $('sheetList');
  if (sl) {
    sl.innerHTML = M.lists.map(x => '<li role="button" tabindex="0" data-k="' + x.key + '"' + (x.key === curKey ? ' class="on"' : '') + '>'
      + '<span class="ck">✓</span><span><div class="nm">' + esc(x.name) + '</div><div class="ds">' + esc(x.desc || '') + '</div></span>'
      + '<span class="ct">' + x.ids.length + ' 词</span></li>').join('');
  }
  const head = $('listhead'), w = $('listwrap');
  if (head && w) w.style.setProperty('--head-h', head.getBoundingClientRect().height + 'px');
}
try { $('sheet').toggleAttribute('inert', true); } catch (e) {}   // 初始关闭态：退出 Tab 序列与无障碍树
function openSheet(on) {
  const s = $('sheet'), m = $('sheetMask'), app = $('app');
  if (!s || !m) return;
  s.classList.toggle('on', on);
  m.classList.toggle('on', on);
  // 关闭态必须退出 Tab 序列和无障碍树：原来只靠 transform 移出屏幕，4 个 li 仍可聚焦，
  // Tab 会把离屏面板滚进视口；打开时也不移焦，关闭后焦点永远停在看不见的元素上。
  s.toggleAttribute('inert', !on);
  s.setAttribute('aria-modal', on ? 'true' : 'false');
  if (app) app.querySelectorAll('header, main, #playbar').forEach(el => el.toggleAttribute('inert', on));   // 打开时背景不可交互
  if (on) {
    const first = s.querySelector('li[tabindex]');
    if (first) { try { first.focus(); } catch (e) {} }
  } else {
    const f = $('lhFilter');
    if (f) { try { f.focus(); } catch (e) {} }
  }
}
function renderList() {
  const L = lists.get(curKey);
  const ul = $('list');
  if (!L || !L.ids.length) { ul.innerHTML = '<li class="empty">这一档目前没有单词</li>'; return; }
  const item = (id, i) => {
    const w = M.words[id];
    // li 不能挂 role="button"：那会覆盖 listitem 语义，读屏不报「列表共 78 项」也没有位置信息。
    // 可点击性交给内层 <button class="row">；aria-label 带序号与间隔。
    // 盲听时 label 不含单词 —— 视觉上被 blur 遮住的答案不能在无障碍树里原样暴露。
    // 行首竖条 = 这个词要播几遍（1 根 = 只播 1 遍，3 根 = 播 3 遍）。**所有词都出竖条**，语义统一：
    // 「竖条数 = 播放遍数、亮 = 已播」。播到第几遍由 highlight() 点亮前几根。
    const total = Math.max(1, (L.occ && L.occ.get(id) || []).length);
    // 容器按 --pip-n 算宽度（CSS calc）；根数钳到 3 —— 超过 3 根会被 flex 压成发丝线（实测 4 根 1.75px、5 根 1px）
    const shown = Math.min(3, total);
    const pips = '<span class="pips" aria-hidden="true" style="--pip-n:' + shown + '">' + '<i></i>'.repeat(shown) + '</span>';
    const occTxt = total > 1 ? '，共播 ' + total + ' 遍' : '';       // 读屏用户靠这句知道这词要播几遍
    const label = blindOn ? ('第 ' + (i + 1) + ' 项，先听，猜是哪个词' + occTxt) : ('第 ' + (i + 1) + ' 项 ' + w.w + '，间隔 ' + fmtS(w.s) + occTxt);
    return '<li data-id="' + esc(id) + '" data-i="' + i + '">'
      + '<button type="button" class="row" tabindex="-1" aria-label="' + esc(label) + '">'
      + pips + '<span class="n">' + (i + 1) + '</span><span class="w" lang="en">' + esc(w.w) + '</span><span class="s">' + (w.s != null ? fmtS(w.s) + '后' : '') + '</span>'   // 加「后」：原来裸数值「7 小时」判断不了是「还有 7 小时复习」还是「学了 7 小时」
      + '</button></li>';
  };
  // 列表本身始终是一份正常列表（有头有尾，手动滚动不循环）；循环只体现在播放顺序上（liOfNext 末尾接回开头）
  keepFocus(ul, a => { const li = a.closest('li[data-id]'); return li ? li.dataset.id : null; },
    k => ul.querySelector('li[data-id="' + k + '"] button.row'),
    () => { ul.innerHTML = L.ids.map((id, i) => item(id, i)).join(''); });   // 不加尾部 spacer：否则滚到底会多出 50vh 的空白
}
let lastHi = null;
function liOfNext() {                       // 「在播词的下一个词」= 当前高亮项在列表里的下一项（DOM 顺序即播放顺序）
  const ul = $('list');
  if (!ul) return null;
  const hi = lastHi && ul.contains(lastHi) ? lastHi : null;
  if (!hi) return null;
  const nxt = hi.nextElementSibling;
  if (nxt && nxt.dataset && nxt.dataset.id) return nxt;                 // 同一份里的下一项
  if (S.loop) {                                                          // 循环播放：最后一项的下一项 = 第一项（列表本身不循环）
    return ul.querySelector('li[data-id]');
  }
  return null;                                                            // 非循环播到最后 → 尾部留空
}
function glide(wrap, target) {
  if (RM.matches) { wrap.scrollTop = target; return; }   // 减少动效：直接跳到位，不做 300~450ms 平滑滚动                 // 平滑滚动：时长随距离增加但有上下限 —— 列表很长不会滚太久、很短不会一闪而过
  const start = wrap.scrollTop, diff = target - start;
  if (!diff) return;
  const dur = Math.max(300, Math.min(450, 250 + Math.abs(diff) * 0.12));   // 300ms ~ 450ms，与卡片弹簧收敛时间接近
  let t0 = null;                                                             // 用 rAF 的时间戳做基准，避免与 performance.now() 不同步
  cancelAnimationFrame(wrap._glide);
  const step = now => {
    if (t0 === null) t0 = now;
    const p = Math.min(1, Math.max(0, (now - t0) / dur));
    wrap.scrollTop = start + diff * (1 - Math.pow(1 - p, 3));               // easeOutCubic
    if (p < 1) wrap._glide = requestAnimationFrame(step); else wrap._glide = 0;
  };
  wrap._glide = requestAnimationFrame(step);
}
function cancelGlide() {                       // 用户手动滚列表时打断自动滚动动画
  const w = $('listwrap');
  if (w && w._glide) { cancelAnimationFrame(w._glide); w._glide = 0; }
}
function liOfPrev() {                       // 「在播词的上一个词」= 当前高亮项的上一项（循环播放时首项的上一项 = 末项）
  const ul = $('list');
  if (!ul) return null;
  const hi = lastHi && ul.contains(lastHi) ? lastHi : null;
  if (!hi) return null;
  const pv = hi.previousElementSibling;
  if (pv && pv.dataset && pv.dataset.id) return pv;
  if (S.loop) return ul.lastElementChild;
  return null;
}
function placeLi(li, extraUp) {              // 让某一项平滑滚到表头下方 10px（只滚列表容器）；extraUp = 上面再多露几行
  const wrap = $('listwrap'), head = $('listhead');
  if (!wrap || !li) return;
  const headH = head ? head.offsetHeight : 0;
  const rowH = li.offsetHeight || 44;
  // 用 getBoundingClientRect 相对算：li.offsetTop 的参照元素不一定是列表容器，滚动位置会偏
  const top = wrap.scrollTop + li.getBoundingClientRect().top - wrap.getBoundingClientRect().top;
  glide(wrap, Math.max(0, top - headH - 10 - (extraUp || 0) * rowH));
}
function scrollToNext() {                    // 「在播词」落在第二行：上一行是上一个词、下一行是下一个词，能看到上下文
  const ul = $('list');
  const hi = ul && lastHi && ul.contains(lastHi) ? lastHi : null;
  if (hi) placeLi(hi, 1);                    // 目标行往下移一行 → 在播词在第二行（列表第一项时自然落在第一行）
  // 没有高亮项（词已移出本档）：列表不动，避免滚到底露出空白
}
function setRoving(li) {                   // roving tabindex：整个列表只有一项 tabindex=0
  const ul = $('list');
  if (!ul) return;
  ul.querySelectorAll('button.row').forEach(b => b.setAttribute('tabindex', '-1'));
  const b = li && li.querySelector('button.row');
  if (b) b.setAttribute('tabindex', '0');
}
function highlight(scroll, liOverride) {
  const ul = $('list'), L = lists.get(curKey);
  if (!ul || !L) return;
  if (lastHi) {
    lastHi.classList.remove('cur'); lastHi.removeAttribute('aria-current');
    const lb = lastHi.querySelector('button.row'); if (lb) { lb.removeAttribute('aria-current'); lb.removeAttribute('data-label-base'); }
  }
  const q = 'li[data-id="' + String(curId).replace(/"/g, '\\"') + '"]';
  const li = (liOverride && liOverride.classList ? liOverride : null)      // 只接受真正的元素
    || ul.querySelector(q);
  if (li) {
    li.classList.add('cur'); lastHi = li;
    const btn = li.querySelector('button.row');
    if (btn) btn.setAttribute('aria-current', 'true');      // 挂焦点元素本身，而不是 li
    // 重复词：点亮当前行已播的竖条（播到第几遍就亮几根）+ 补「2/3」小字
    const o = occOf(L, curId, L.curPos);
    const total = Math.max(1, (L.occ && L.occ.get(curId) || []).length);
    const pips = li.querySelector('.pips');
    if (pips) {
      const n = o ? o.n : 1;
      [...pips.children].forEach((el, k) => el.classList.toggle('on', k < n));
      // data-occ 只在 occOf 有结果时写；curPos=-1（刚切档/未播放）时不写，避免出现错误的 "1/1"
      if (o) li.setAttribute('data-occ', o.n + '/' + o.total); else li.removeAttribute('data-occ');
      if (total > 1) {
        let tag = li.querySelector('.occ');
        if (!tag) { tag = document.createElement('span'); tag.className = 'occ'; tag.setAttribute('aria-hidden', 'true'); btn.appendChild(tag); }
        tag.textContent = o ? o.n + '/' + o.total : '';
      }
    }
    // 读屏：当前行 label 追加「第 n/N 遍」（renderList 只在切档/切盲听时跑，位置变化必须在这里更新）
    if (btn && o && o.total > 1) {
      const base = btn.getAttribute('data-label-base') || btn.getAttribute('aria-label') || '';
      if (!btn.hasAttribute('data-label-base')) btn.setAttribute('data-label-base', base);
      btn.setAttribute('aria-label', btn.getAttribute('data-label-base') + '，第 ' + o.n + '/' + o.total + ' 遍');
    }
  }
  // 其它行：按「已经播完几遍」点亮 —— 位置 < curPos 的出现算已播完。
  // （原来其它行全部熄灭，用户回看列表看不出哪些词已经听过。）
  // 只播 1 遍的词播完后也亮 1 根，和「亮 = 已播」的语义一致。
  for (const other of ul.querySelectorAll('li[data-id]')) {
    if (li && other === li) continue;
    const oid = other.dataset.id, arr = L.occ && L.occ.get(oid), pips = other.querySelector('.pips');
    if (!pips) continue;
    const done = arr ? arr.filter(pos => pos >= 0 && pos < L.curPos).length : 0;
    [...pips.children].forEach((el, k) => el.classList.toggle('on', k < done));
  }
  for (const other of ul.querySelectorAll('li .occ')) if (!li || !li.contains(other)) other.remove();
  setRoving(li);
  if (scroll) scrollToNext();
}
function showUnit(u) {                        // 不依赖播放进度，直接把单元进度显示成第 u 个（切词瞬间用）
  const ul = $('units'), txt = $('progt');
  if (!ul) return;
  const kids = ul.querySelectorAll('span[data-u]');
  for (let i = 0; i < kids.length; i++) {
    const k = Number(kids[i].dataset.u);
    kids[i].classList.toggle('on', k === u);
    kids[i].classList.toggle('done', k < u);
  }
  const plan = curId ? planUnits(curId) : null;
  if (txt && plan && plan.steps[u]) txt.textContent = unitLabel(plan.steps, u);
  lastUnit = u;
}
// 生成一张词卡的内部 HTML（当前卡与下面的底卡共用）
/* 分音节开关：点顶部大单词 → 顶部与「音标后的单词」互换内容（样式都不变，只换内容）。
   全局生效并持久化（localStorage 'al.sylSwap'，经 store 封装），退出重进保持上次的结果。 */
let sylSwap = !!store.get('sylSwap', false);
function wordHtmlOf(w) {
  const hasSyl = Array.isArray(w.syl) && w.syl.length > 1;
  const sylH = hasSyl ? w.syl.map(esc).join('<i class="sd" aria-hidden="true">·</i>') : esc(w.w);   // 间隔点对读屏隐藏，否则被念成「间隔号」
  const plainH = esc(w.w);
  return sylSwap ? { top: plainH, wd: sylH } : { top: sylH, wd: plainH };
}
function setSylSwap(v) {
  sylSwap = !!v;
  store.set('sylSwap', sylSwap);
  renderNow();                              // renderNow 内部会调 renderGhosts，底卡一起更新
}
function cardInner(w, posText, famText) {
  const hw = wordHtmlOf(w);
  const senses = (w.senses || []).filter(s => s && s.zh).slice(0, 3);
  const mark = ['①', '②', '③'];
  const posTag = w.pos ? '<b class="pos">' + esc(w.pos) + '</b>' : '';
  const defHtml = senses.length
    ? posTag + senses.map((s, i) => (senses.length > 1 ? '<b class="mk">' + mark[i] + '</b>' : '') + esc(s.zh)).join('<i class="gap"></i>')
    : posTag + esc(w.def || '');
  return '<div class="meta"><span>' + esc(posText) + '</span><span>' + esc(famText) + '</span></div>'
    + '<div class="word" lang="en">' + hw.top + '</div>'
    + '<div class="ipa">' + (w.ipa ? '<span class="ph" aria-hidden="true">' + esc(w.ipa) + '</span>' : '')
    + '<span class="wd" lang="en">' + hw.wd + '</span></div>'        // 音标 + 1em 间距 + 单词（与音标同字体）
    + '<div class="def">' + defHtml + '</div>'
    + '<div class="ex">' + esc(w.ex || '') + '</div>';
}
function famTextOf(w) {
  const fam = [];
  if (w.s != null) fam.push((M.algo === 'fsrs' ? '记忆稳定性 ' : '间隔 ') + fmtS(w.s));
  if (w.r != null) fam.push('回忆率 ' + Math.round(w.r * 100) + '%');
  if (w.lp) fam.push('遗忘 ' + w.lp + ' 次');
  return fam.join(' · ');
}
// 底卡：渲染「下一个词」和「下下个词」—— 拖拽时底卡上浮能看到下一张的内容
function renderGhostAt(d, nid) {            // 把第 d 张底卡渲染成指定词（没有就清空）
  const L = lists.get(curKey);
  const g = document.querySelector('#stackwrap .ghost[data-depth="' + d + '"]');
  if (!g || !L) return;
  if (!nid || !M || !M.words[nid]) { g.innerHTML = ''; return; }
  const i = L.index.get(nid);
  g.innerHTML = cardInner(M.words[nid], L.name + '  ' + (i == null ? '已移出本档' : (i + 1) + ' / ' + L.ids.length), famTextOf(M.words[nid]));
}
function renderCover(nid) {                 // 临时层：右滑的「上一张」/ 左滑新进入卡堆的卡片
  const L = lists.get(curKey);
  const g = document.querySelector('#stackwrap .ghost.cover');
  if (!g || !L) return;
  if (!nid || !M || !M.words[nid]) { g.innerHTML = ''; return; }
  const i = L.index.get(nid);
  g.innerHTML = cardInner(M.words[nid], L.name + '  ' + (i == null ? '已移出本档' : (i + 1) + ' / ' + L.ids.length), famTextOf(M.words[nid]));
}
function renderGhosts() {                   // 默认：底卡1 = 下一个词，底卡2 = 再下一个
  const L = lists.get(curKey);
  let id = curId, pos = L ? L.curPos : -1;
  for (const d of [1, 2]) {
    const nid = id ? nextOf(id, pos) : null;
    renderGhostAt(d, nid);
    if (nid) pos = L.pendingPos;
    id = nid;
  }
}
function renderNow() {
  const w = M && curId && M.words[curId];
  const L = lists.get(curKey);
  if (!w) { $('word').textContent = M ? '（空）' : ''; $('ipa').textContent = $('def').textContent = $('ex').textContent = $('pos').textContent = $('fam').textContent = ''; return; }
  const i = L && L.index.get(curId);
  $('pos').textContent = (L ? L.name : '') + '  ' + (i == null ? '已移出本档' : (i + 1) + ' / ' + L.ids.length);
  // 卡片顶部只保留位置信息：FSRS 调度元数据（记忆稳定性 / 回忆率）与「听音识词」无关，
  // 却占据注意力最集中的区域。指标仍在列表右列可见（见 item()）。
  $('fam').textContent = '';
  // 单词按音节展示（牛津划分）：音节之间加一个浅色间隔点，和拼读音频的音节停顿对应
  const hw = wordHtmlOf(w);                    // 顶部大单词与「音标后的单词」内容可互换（sylSwap）
  $('word').innerHTML = hw.top;
  // aria-label 要带上单词本身：原来只有「切换分音节显示」，读屏用户聚焦全页最重要的信息时
  // 听到的是功能说明而不是单词（复验实测 accName 就是那句提示）
  $('word').setAttribute('aria-label', w.w + '，切换分音节显示');
  // 音标行：音标 + 1em 间距 + 单词（字号一致）；词性移到义项行首
  // 音标对读屏隐藏（IPA 任何语音引擎都念不出来），单词标 lang="en"（否则中文 TTS 会逐字母念英文）
  $('ipa').innerHTML = (w.ipa ? '<span class="ph" aria-hidden="true">' + esc(w.ipa) + '</span>' : '')
    + '<span class="wd" lang="en">' + hw.wd + '</span>';
  // 义项：最多三条，序号标签加粗并用主题色，义项之间留一点空隙；例句由后端从这几条里选一条完整的
  const senses = (w.senses || []).filter(s => s && s.zh).slice(0, 3);
  const mark = ['①', '②', '③'];               // 圆圈数字序号
  const posTag = w.pos ? '<b class="pos">' + esc(w.pos) + '</b>' : '';     // 词性放在中文解释之前
  $('def').innerHTML = senses.length
    ? posTag + senses.map((s, i) => (senses.length > 1 ? '<b class="mk">' + mark[i] + '</b>' : '') + esc(s.zh)).join('<i class="gap"></i>')
    : posTag + esc(w.def || '');
  $('ex').textContent = w.ex || '';
  renderGhosts();
  if (w) setBlind(!!S.hide && !manualReveal);
}
function renderUpdated() {
  if (!M) return;
  const d = new Date(M.generated);
  const today = new Date().toDateString() === d.toDateString();
  const hm = d.toTimeString().slice(0, 5);
  $('upd').textContent = '列表更新于 ' + (today ? '今天 ' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + hm;
}
function renderSleep() {                     // 定时关闭启用时在播放区常驻倒计时（原来是空函数，设完就看不见）
  const el = $('sleepTag');
  if (!el) return;
  if (!sleepAt) { el.hidden = true; el.textContent = ''; return; }
  const left = Math.max(0, Math.ceil((sleepAt - Date.now()) / 60000));
  el.hidden = false;
  el.textContent = left > 0 ? ('定时：' + left + ' 分钟后停止') : '定时：即将停止';
}
function renderAll() { renderTabs(); renderList(); renderNow(); renderUpdated(); highlight(true); updateMediaSession(); }

function switchList(key) {
  if (key === curKey || !lists.has(key)) return;
  const wasPlaying = E.started && !audio.paused;
  if (curId) savePos(curKey, curId);
  E.stop();
  curKey = key;
  store.set('list', key);
  curId = locateIn(key);
  renderTabs(); renderList(); renderNow(); highlight(true); updateMediaSession();
  if (wasPlaying && curId) E.start(curId);
}

/* ---------- 设置 ---------- */
/* 清单更新后清掉不再被引用的旧片段，避免旧音频残留在缓存里被播出来 */
async function pruneClips() {
  if (!window.caches || !M) return;
  try {
    const c = await caches.open('clips');
    const curV = String(M.audio_version || '0');
    for (const req of await c.keys()) {
      const m = req.url.match(/\/data\/a\/v([^/]+)\/([0-9a-f]{16})\.mp3$/);
      if (m && m[1] !== curV) { await c.delete(req); delete clipT[m[2]]; }   // 旧版本：自动淘汰，无需手动清缓存
    }
    store.set('clipT', clipT);
    await enforceClipCap(0);                    // 再按容量上限收一收
  } catch (e) { console.warn('pruneClips', e); }
}
function initSettings() {
  paintStructDesc();
  document.querySelectorAll('.seg').forEach(seg => {
    const k = seg.dataset.k;
    const vals = seg.dataset.v.split(',');
    const labels = (seg.dataset.l || seg.dataset.v).split(',');
    seg.innerHTML = vals.map((v, i) => '<button type="button" role="radio" data-v="' + v + '">' + labels[i] + '</button>').join('');
    const paint = () => seg.querySelectorAll('button').forEach(b => {
      const on = String(S[k]) === b.dataset.v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');     // 选中态原来只靠背景色，读屏不可判定
      b.tabIndex = on ? 0 : -1;                                  // roving tabindex：组内只留一个 Tab 停靠点
    });
    paint();
    // 左右方向键在组内移动焦点并选中（APG Radio Group Pattern）；原来 4 个按钮都能 Tab 进入，
    // 键盘用户要按 4 次 Tab 才走出这一栏，还要逐个听「未选中」才找到当前档。
    seg.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const bs = [...seg.querySelectorAll('button')];
      const cur = bs.findIndex(b => b.tabIndex === 0);
      if (cur < 0) return;
      e.preventDefault();
      const nxt = bs[(cur + (e.key === 'ArrowRight' ? 1 : -1) + bs.length) % bs.length];
      nxt.click(); nxt.focus();
    });
    seg.addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      const v = b.dataset.v;
      // 档位值是数字/布尔，但「播放结构」是字符串 key（std/lite/we/word）：
      // 直接 Number('std') 会变成 NaN，这里非数字就按字符串存。
      const num = Number(v);
      S[k] = v === 'true' ? true : v === 'false' ? false : (Number.isNaN(num) ? v : num);
      store.set('settings_v3', S);
      if (k === 'sleepMin') applySleep(S[k]);
      if (k === 'struct') paintStructDesc();
      paint();
      settingsDirty = true;
      if (k === 'rate') { audio.playbackRate = S.rate; updateMediaSession(); }
    });
  });
  document.querySelectorAll('.sw input').forEach(inp => {
    const k = inp.dataset.k;
    inp.checked = !!S[k];
    inp.addEventListener('change', () => { S[k] = inp.checked; store.set('settings_v3', S); settingsDirty = true; if (k === 'hide') { manualReveal = false; setBlind(!!S.hide); } if (k === 'msCard') bindMediaKeys(inp.checked); });
  });
}
let settingsDirty = false;

/* ---------- 事件 ---------- */
/* 双击检测：双击单词卡 / 双击列表里的词 = 切词；操作播放区也会恢复自动滚动 */
let tapT = 0, tapEl = null, tapKey = null;   // tapKey：按 dataset.id 记上次点的词（盲听下重建列表后元素引用会失效）
function dbl(el, fn) {
  const now = Date.now();
  // 按 dataset.id 比较而不是元素引用：盲听下第一次点击会 revealNow() 重建整个列表，
  // 旧元素引用失效 → 第二次点击被当成新的第一次，双击不切词。
  const key = el && el.dataset ? el.dataset.id : null;
  if (key && tapKey === key && now - tapT < 380) { tapT = 0; tapKey = null; fn(); return true; }
  tapT = now; tapKey = key;
  return false;
}
$('play').onclick = () => { askNotify(); autoScroll = true; togglePlay(); scrollToNext(); };
$('prev').onclick = () => { autoScroll = true; jump(-1); };
$('next').onclick = () => { autoScroll = true; jump(1); };
/* 定时关闭：改在设置面板里选（关 / 15 / 30 / 60 分钟），立即生效 */
function applySleep(min) {
  const n = Number(min) || 0;
  sleepAt = n ? Date.now() + n * 60000 : 0;
  renderSleep();
  status(n ? '定时关闭：' + n + ' 分钟后停止播放' : '定时关闭已取消');
}
$('lhRefresh').onclick = () => { try { refreshList(true); } catch (e) { status('刷新失败：' + e.message, true); } };
$('errRetry').onclick = () => {
  if (audioErr) {                          // 音频失败：重新拉音频（重播当前词），不是刷新清单
    audioErr = false; hideLoadErr();
    try { if (curId) E.start(curId); } catch (e) { status('重试失败：' + e.message, true); }
    return;
  }
  try { refreshList(true); } catch (e) { status('重试失败：' + e.message, true); }
};
// 弹窗的两个出口：右上角 X + 点 backdrop（原生 <dialog> 点 backdrop 默认不关）
$('dlgX').onclick = () => { try { $('dlg').close(); } catch (e) {} };
$('dlg').addEventListener('click', e => { if (e.target === $('dlg')) { try { $('dlg').close(); } catch (x) {} } });
$('lhFilter').onclick = () => openSheet(true);
$('sheetMask').onclick = () => openSheet(false);
$('sheetList').onclick = e => {
  const li = e.target.closest('li[data-k]');
  if (!li) return;
  switchList(li.dataset.k);
  openSheet(false);                                      // 选完自动收起
};
$('sheetList').onkeydown = e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const li = e.target.closest('li[data-k]');
  if (!li) return;
  e.preventDefault();
  li.click();
};
document.addEventListener('keydown', e => { if (e.key === 'Escape') openSheet(false); });
function tapFx(li) {                        // 击中态：按下瞬间给一个短促的高亮反馈
  if (!li) return;
  li.classList.add('tap');
  clearTimeout(li._tapT);
  li._tapT = setTimeout(() => li.classList.remove('tap'), 240);
}
$('list').onclick = e => {
  const li = e.target.closest('li[data-id]');
  if (!li) return;
  tapFx(li);
  const cut = dbl(li, () => { autoScroll = true; cycleFrom(li.dataset.id); setTall(false); }); // 双击切词（高亮与滚动都回到中间那份），并收起展开的列表；同一个词反复点会依次切遍数
  if (blindOn && !cut) revealNow();        // 遮住时单击先显示当前词，不切词
};
$('list').onkeydown = e => {
  const btn = e.target.closest('button.row');
  if (!btn) return;
  const li = btn.closest('li[data-id]');
  if (!li) return;
  if (e.key === 'Enter' || e.key === ' ') {
    // 键盘单次激活：不能要求 380ms 内连按两次（WCAG 2.1.1 不允许对单次按键有时序要求）。
    // 触屏的双击手势保留 —— 那是核心体验，走 $('list').onclick 的 dbl()。
    e.preventDefault();
    autoScroll = true; cycleFrom(li.dataset.id); setTall(false);   // 盲听下也直接切词：renderNow 会按 S.hide 重新遮住，答案不泄露
    return;
  }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
    e.preventDefault();
    const all = [...$('list').querySelectorAll('li[data-id]')];
    const i = all.indexOf(li);
    const j = e.key === 'ArrowDown' ? Math.min(all.length - 1, i + 1)
            : e.key === 'ArrowUp' ? Math.max(0, i - 1)
            : e.key === 'Home' ? 0 : all.length - 1;
    const t = all[j];
    if (t) {
      setRoving(t);
      const b = t.querySelector('button.row');
      if (b) { b.focus(); try { b.scrollIntoView({ block: 'nearest' }); } catch (x) {} }
    }
  }
};
// #now 不再是 role="button"（那会把卡片内容整棵从无障碍树剪掉），所以它的 keydown 也去掉。
// 揭示动作由真实的 <button id="hint"> 承担（盲听时显示、键盘可达），click 冒泡到 #now 即可。
// #word 是独立的可聚焦按钮：Enter/Space 切换分音节显示（click 在手势 IIFE 里处理，pointer capture 会重定向 target）。
$('word').onkeydown = e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  e.stopPropagation();
  setSylSwap(!sylSwap);
};
$('now').onclick = () => {
  revealNow();
  // 点单词卡只把列表切回自动定位（滚回当前词），不切词；切词走上一首/下一首按钮或双击列表项
  autoScroll = true; userScrollIntent = false;
  highlight(true);
};
/* 减少动效：CSS 侧已有 7 处 @media (prefers-reduced-motion)，但 JS 弹簧是 rAF 驱动的，完全不读这个偏好。
   卡片飞出（520px + 旋转 14°）、下拉回弹、列表 glide、底部橡皮筋都会照常播放，对前庭敏感用户最不舒服。
   跟手阶段（pointermove 里直接赋值）不动 —— 那是用户自己驱动的位移，不算自动动画。 */
const RM = (() => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)'); } catch (e) { return { matches: false }; }
})();
/* ---------- 卡片堆叠：左右拖动切词（弹簧驱动，整栈按层移动） ----------
   姿态 = f(depth)：depth 0 = 当前卡，1 / 2 = 下面两张（下移 18px、缩到 .945 / .89、变淡）。
   左滑：整栈上移一格 —— 当前卡飞出，底卡1 弹到顶层，底卡2 上移一层，新卡片淡入第三层。
   右滑：整栈下移一格 —— 上一张从左侧原路飞回顶层，当前卡压回第一层，底卡1 退到第二层，底卡2 被挤出。
   一个进度值 p 驱动全部元素；拖拽时 p 跟手，松手后弹簧接管并继承手势速度（中途再抓不跳）。 */
(function () {
  const now = $('now');
  if (!now) return;
  const FLY_X = -520, FLY_R = -14;            // 左滑飞出的落点（负值 = 左侧）
  const STACK_Y = 18, STACK_S = 0.055;        // 每层：下移 18px、缩 5.5%
  const THRESH = 0.3, VEL = 1.2;            // VEL 按「最近 100ms 窗口」的新口径重标：窗口速度比全程平均灵敏，0.6 会被普通拖拽触发
  const K = 260, C = 26;                      // 弹簧刚度 / 阻尼
  const S = { p: 0, v: 0, target: 0, dir: 0, running: false, dragging: false };
  let x0 = 0, y0 = 0, t0 = 0, dx = 0, moved = false, swiped = false, p0 = 0, lastT = 0, downTarget = null;
  const hist = [];                             // 最近 100ms 的 (t, x)，用于算释放速度

  const g1 = () => document.querySelector('#stackwrap .ghost[data-depth="1"]');
  const g2 = () => document.querySelector('#stackwrap .ghost[data-depth="2"]');
  const cover = () => document.querySelector('#stackwrap .ghost.cover');

  // 姿态：depth 可以是小数（过渡中），超出 2 就淡出
  function pose(d) {
    return { ty: STACK_Y * d, sc: 1 - STACK_S * d, op: d <= 0 ? 1 : d >= 2 ? Math.max(0, 0.6 * (1 - (d - 2))) : 1 - 0.15 * d };
  }
  const MASK_K = 32;                           // 每层的底部遮罩高度（与 style.css 静态规则一致：depth1=52、depth2=84）
  function setPose(el, d) {
    const q = pose(d);
    el.style.transform = 'translateY(' + q.ty + 'px) scale(' + q.sc + ')';
    el.style.opacity = String(q.op);
    // 底部遮罩高度随 depth 变化：盖住「被当前卡遮住后露出的那截边缘」里的文字。
    // d 连续变化 → 遮罩平滑收起到 0，卡片从卡堆弹出时例句才露出来。
    el.style.setProperty('--mask', (MASK_K * d).toFixed(1) + 'px');
  }

  function prepRight() {                      // 右滑：临时层装「上一张」，盖在最上面
    const cv = cover();
    if (!cv || !curId) return;
    const Lr = lists.get(curKey);
    renderCover(prevOf(curId, Lr ? Lr.curPos : -1));
    cv.classList.remove('far');                // 右滑的临时层是「上一张」，要完整内容
    cv.style.zIndex = '4';
  }
  function prepLeft() {                       // 左滑：临时层装新进入第三层的卡片
    const cv = cover();
    if (!cv || !curId) return;
    const Lp = lists.get(curKey);
    let pos = Lp ? Lp.curPos : -1;
    const n1 = nextOf(curId, pos); if (n1) pos = Lp.pendingPos;
    const n2 = n1 ? nextOf(n1, pos) : null; if (n2) pos = Lp.pendingPos;
    renderCover(n2 ? nextOf(n2, pos) : null);
    cv.classList.add('far');                   // 左滑的临时层是「新进入第三层的卡片」，同样只留 meta + 单词
    cv.style.zIndex = '1';
  }

  function applyStack() {
    const a = g1(), b = g2(), cv = cover();
    if (!a || !b) return;
    const p = S.p, q = 1 - p;
    if (S.dir === 0) {                        // 中性：全部回 CSS 静止姿态
      now.style.transform = ''; now.style.opacity = ''; now.style.removeProperty('--mask');
      a.style.transform = ''; a.style.opacity = ''; a.style.removeProperty('--mask');
      b.style.transform = ''; b.style.opacity = ''; b.style.removeProperty('--mask');
      if (cv) { cv.style.transform = ''; cv.style.opacity = ''; }
    } else if (S.dir < 0) {                   // 左滑：整栈上移一格
      now.style.transform = 'translateX(' + (FLY_X * p) + 'px) rotate(' + (FLY_R * p) + 'deg)';
      now.style.opacity = String(Math.max(0, 1 - p * 1.2));
      setPose(a, q);                          // 底卡1：depth 1 → 0
      setPose(b, 1 + q);                      // 底卡2：depth 2 → 1
      if (cv) {                               // 新卡片淡入第三层
        const z = pose(2);
        cv.style.transform = 'translateY(' + z.ty + 'px) scale(' + z.sc + ')';
        cv.style.opacity = String(0.6 * p);
      }
    } else {                                  // 右滑：整栈下移一格
      setPose(now, p);                        // 当前卡：depth 0 → 1
      setPose(a, 1 + p);                      // 底卡1：depth 1 → 2
      setPose(b, 2 + p);                      // 底卡2：depth 2 → 挤出
      if (cv) {                               // 上一张沿飞出轨迹原路飞回顶层
        cv.style.transform = 'translateX(' + (FLY_X * q) + 'px) rotate(' + (FLY_R * q) + 'deg)';
        cv.style.opacity = String(Math.max(0, 1 - q * 1.2));
      }
    }
  }

  function tickStack(t) {
    if (!S.running) return;
    const dt = Math.min(0.032, (t - lastT) / 1000 || 0.016); lastT = t;
    if (!S.dragging) {
      const a = -K * (S.p - S.target) - C * S.v;
      S.v += a * dt; S.p += S.v * dt;
      // 提交阈值：切词方向放宽到 p>0.97（透明度在 p=0.833 就归零，原来要跑到 |p-1|<0.002 才提交，
      // 中间约 249ms 卡片已经看不见但还没切词）。p=0.97 时卡片已透明、底卡已就位，肉眼不可辨。
      const done = S.target === 1 ? (S.p > 0.97 && Math.abs(S.v) < 0.6)
                                  : (Math.abs(S.p - S.target) < 0.002 && Math.abs(S.v) < 0.02);
      if (done) {
        S.p = S.target; S.v = 0;
        applyStack();
        if (S.target === 1) { commitSwipe(); return; }
        S.dir = 0;                              // 回弹收敛后才清方向，再走一次中性清理（清内联样式）
        applyStack();
        S.running = false;
        return;
      }
    }
    applyStack();
    requestAnimationFrame(tickStack);
  }
  function startStack() {
    if (S.running) return;
    S.running = true; lastT = performance.now();
    requestAnimationFrame(tickStack);
  }

  // 切词：p 到 1 时整栈已到位，换新词并把 p 归零 —— 新卡片原地就位
  function commitSwipe() {
    const d = S.dir;
    autoScroll = true; userScrollIntent = false;
    jump(-d);                                 // S.dir 左滑=-1 / 右滑=+1；jump 约定 dir>0 = 下一个，所以取反
    const cv = cover();
    if (cv) { cv.style.zIndex = ''; cv.classList.remove('far'); cv.innerHTML = ''; }
    S.dir = 0; S.target = 0; S.p = 0; S.v = 0; S.running = false;
    applyStack();
  }

  now.addEventListener('pointerdown', e => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (!e.isPrimary) return;                    // 第二根手指误触会重置拖拽基准，卡片瞬间跳变
    // #now 内的按钮（#hint / #errRetry）不参与卡片手势：setPointerCapture 会把 click 的 target
    // 重定向到 #now，鼠标点击时按钮的 onclick 就不触发了（验收实测：触摸 ✓ 键盘 ✓ 鼠标 ✗）。
    if (e.target && e.target.closest && e.target.closest('button')) return;
    downTarget = e.target;                      // setPointerCapture 之后 click 的 target 会变成 #now，先记下原始落点
    swiped = false;                             // 新手势开始，清掉上次残留的拦截标记
    S.dragging = true; moved = false; dx = 0; hist.length = 0;
    x0 = e.clientX; y0 = e.clientY; t0 = performance.now();
    p0 = S.p;                                 // 从当前姿态接手（弹簧中途也能抓，不跳）
    S.v = 0;
    now.classList.add('swiping');
    try { now.setPointerCapture(e.pointerId); } catch (x) {}
    startStack();
  });
  now.addEventListener('pointermove', e => {
    if (!S.dragging) return;
    const ddx = e.clientX - x0, ddy = e.clientY - y0;
    if (!moved) {
      if (Math.abs(ddx) < 8 && Math.abs(ddy) < 8) return;   // 8px 以内算点击
      if (Math.abs(ddy) > Math.abs(ddx)) {                   // 纵向意图：让给下拉刷新
        // 也要标记 swiped：否则松手时的 click 会被当成点击，误触顶部分音节互换
        S.dragging = false; swiped = true; now.classList.remove('swiping'); return;
      }
      moved = true;
      S.dir = ddx < 0 ? -1 : 1;
      if (S.dir > 0) prepRight(); else prepLeft();
    }
    dx = ddx;
    hist.push({ t: performance.now(), x: ddx });
    if (hist.length > 40) hist.shift();
    const w = now.getBoundingClientRect().width;
    S.p = Math.max(0, Math.min(1, p0 + (S.dir < 0 ? -ddx : ddx) / w));
    S.v = 0;
  });
  const end = () => {
    if (!S.dragging) return;
    S.dragging = false;
    now.classList.remove('swiping');
    if (!moved) return;                        // 没拖动 → 交给 click（揭示单词 / 恢复列表跟随）
    swiped = true;                             // 拖过了：别让随后的 click 再触发
    // 释放速度取「最近 100ms 窗口」而不是全程平均：Android VelocityTracker 的做法（只用手势最后一段），
    // 否则甩动后稍一停顿就被判成取消。
    const tn = performance.now();
    while (hist.length > 2 && tn - hist[0].t > 100) hist.shift();
    const h0 = hist[0], h1 = hist[hist.length - 1];
    const v = (h1 && h0 && h1.t > h0.t) ? (h1.x - h0.x) / (h1.t - h0.t) : 0;
    const w = now.getBoundingClientRect().width;
    const go = Math.abs(dx) > w * THRESH || Math.abs(v) > VEL;
    // 没拖够时**不要**把 S.dir 归零：applyStack 的中性分支会一帧清空所有内联样式 = 瞬移。
    // 保持方向让弹簧把 p 从当前值拉回 0（p=0 时两个方向的姿态都等于静止姿态），收敛后由 tickStack 清 dir。
    if (!go && RM.matches) { S.dir = 0; S.p = 0; S.v = 0; applyStack(); return; }   // 减少动效：取消时直接归位
    if (go) {                                   // 拖够了：列表立刻开始滚，和卡片弹簧同时起步
      autoScroll = true; userScrollIntent = false;
      // 预判切词后的新在播词（左滑 = 下一项，右滑 = 上一项），让它落在第二行；
      // 不能直接 scrollToNext()：松手时在播词还在第二行、目标没变，glide 会直接返回，列表就等到切词后才动
      const t = S.dir < 0 ? liOfNext() : liOfPrev();
      if (t) {
        placeLi(t, 1);
        // 高亮也提前切到新词：和列表滚动同步，不等卡片弹簧收敛（原来慢一拍）
        if (lastHi) lastHi.classList.remove('cur');
        t.classList.add('cur'); lastHi = t;
      } else scrollToNext();
    }
    if (go && RM.matches) { commitSwipe(); return; }      // 减少动效：直接切词，不做飞出动画
    S.target = go ? 1 : 0;
    // 速度换算：v 是 px/ms，p = dx/w，所以 dp/dt = v × 1000 / w（单位 1/秒）。
    // 原来乘 6，小了约 167 倍 —— 实测慢甩和快甩的收敛时间几乎重合（399ms vs 366ms），手势速度完全没起作用。
    S.v = Math.max(-8, Math.min(8, (S.dir < 0 ? -v : v) / w * 1000));   // 钳制：极端值会让卡片瞬间飞出
    startStack();
  };
  now.addEventListener('pointerup', end);
  now.addEventListener('pointercancel', end);
  // 点顶部大单词：与「音标后的单词」互换内容。stopPropagation 阻止冒泡到 #now（否则会触发揭示单词）；
  // click 统一在 capture 阶段处理（早于 #now.onclick 的揭示单词）：
  // ① 拖拽结束后紧跟的 click 拦掉；② 落点在顶部大单词上 → 与「音标后的单词」互换内容，不触发揭示。
  //    注意不能挂在 #word 上：pointerdown 里的 setPointerCapture 会把 click 的 target 重定向到 #now。
  now.addEventListener('click', e => {
    if (swiped) { swiped = false; e.stopImmediatePropagation(); e.preventDefault(); return; }
    // 键盘激活的 click 是合成的（e.detail === 0），不能用 downTarget —— 那是上一次触摸留下的 stale 值，
    // 否则「先触摸大单词 → 再用键盘按 Enter」会误触发换音节而不是揭示（实测必现）。
    // ⚠️ #now 内新增可激活元素时必须同步扩展这个 guard：否则 swiped 残留会静默吞掉它的首次激活。
    //    guard 必须放在上面 ① if (swiped) 之后 —— 放最顶上会跳过 swiped 的复位。
    const tgt = e.detail === 0 ? null : downTarget;
    if (tgt && tgt.closest && tgt.closest('#word')) {
      e.stopImmediatePropagation();
      setSylSwap(!sylSwap);
    }
    // 点提示按钮不拦截：让它冒泡到 #now.onclick —— 那里做了三件事（revealNow + 恢复列表跟随 + highlight），
    // 在这里只调 revealNow() 会让键盘/AT 用户丢掉「列表切回自动定位」，与指针用户行为不一致。
  }, true);
})();

/* ---------- 通知权限：桌面 PWA（WebAPK）安装时不授予通知权限，媒体通知又归 PWA 自己名下，
   不申请就永远没有播放卡片 / 灵动岛。点播放或设置里的按钮时申请（需要用户手势）。 ---------- */
function askNotify() {
  try {
    if (!('Notification' in window) || Notification.permission !== 'default') return;
    const r = Notification.requestPermission();
    if (r && r.then) r.then(paintNtf).catch(() => {});
  } catch (e) {}
}
function paintNtf() {
  try {
    const b = $('ntf'), p = $('ntfp');
    if (!b || !p) return;
    if (!('Notification' in window)) { b.style.display = 'none'; p.textContent = '当前浏览器不支持系统通知'; return; }
    const st = Notification.permission;
    b.textContent = st === 'granted' ? '已开启' : '开启';
    b.disabled = st === 'granted';
    p.textContent = st === 'granted' ? '系统已允许显示播放卡片'
      : st === 'denied' ? '已被拒绝：需到系统设置里给本应用（不是浏览器）打开通知'
      : '开启后，后台播放会显示灵动岛 / 锁屏播放卡片';
  } catch (e) {}
}
$('ntf').onclick = () => {
  try {
    if (!('Notification' in window)) return;
    const r = Notification.requestPermission();
    if (r && r.then) r.then(paintNtf).catch(() => {});
  } catch (e) {}
};
$('btnSet').onclick = () => {
  settingsDirty = false;
  paintNtf();
  $('about').textContent = M ? ('共 ' + Object.keys(M.words).length + ' 词 · ' + (M.basis || ('熟悉度依据：' + (M.algo === 'fsrs' ? 'FSRS 记忆稳定性' : '复习间隔'))) + ' · 生成于 ' + M.generated.replace('T', ' ').slice(0, 16) + ' · 前端 ' + APP_VERSION + (MSE_OK ? '' : ' · 兼容播放模式')) : '';
  $('dlg').showModal();
};
$('dlg').addEventListener('close', () => {
  if (settingsDirty && E.started && !audio.paused && curId) E.start(curId);
  if (settingsDirty) renderNow();
});
/* 离线下载：把当前列表的词全部缓存到本地；已有缓存的不重复下载；
   进度 = 已缓存词数 / 列表词数；空间不够时按容量规则清理 */
let dlBusy = false;
$('dl').onclick = async () => {
  if (dlBusy || !M) return;
  const L = lists.get(curKey);
  if (!L || !L.ids.length) return;
  dlBusy = true;
  $('dl').disabled = true;
  const ids = L.ids.filter(id => M.words[id]);
  let cached = 0;
  const paint = () => {
    const pct = ids.length ? Math.round(cached / ids.length * 100) : 0;
    $('dlfill').style.width = pct + '%';
    $('dlp').textContent = '已缓存到本地 ' + cached + ' / ' + ids.length + ' 词（' + pct + '%）';
  };
  paint();
  const c = window.caches ? await caches.open('clips') : null;
  for (const id of ids) {
    const w = M.words[id];
    const hs = wordHashes(w);
    let have = 0;
    if (c) { for (const h of hs) { try { if (await c.match(clipUrl(h))) { have++; touchClip(h); } } catch (e) {} } }
    if (have === hs.length) cached++;                       // 已全部缓存，不重复下载
    else { try { for (const h of hs) await getBuf(h); cached++; } catch (e) { /* 失败不计入 */ } }
    paint();
  }
  $('dlp').textContent = '已缓存到本地 ' + cached + ' / ' + ids.length + ' 词' +
    (cached < ids.length ? '（有 ' + (ids.length - cached) + ' 个失败，可再点一次）' : ' · 可离线播放');
  $('dl').disabled = false;
  dlBusy = false;
};
/* 列表只在「启动」和「主动刷新（右上角按钮 / 下拉）」时更新，不再定时或切回前台自动更新 */
let refreshing = false;
async function refreshList(manual) {
  if (refreshing) return;
  refreshing = true;
  autoScroll = true;                    // 下拉刷新同样恢复列表自动滚动
  try {                                   // 不再写「正在刷新列表…」：PTR 指示器已经在显示状态，重复文案是噪音
    const res = await loadManifest();
    if (manual) {
      // 断网时原来也显示「列表已是最新」+ 打对勾 —— 用户以为拿到新词了，实际这次刷新彻底失败
      if (res === 'fail') { status('没连上网，用的还是本地缓存', true); return false; }
      if (res === 'empty') { status('云端还没有列表', true); return false; }
      status('列表已是最新');
    }
    scrollToNext();                     // 并把列表滚到「下一个词在顶部」
    requestAnimationFrame(() => { autoScroll = true; });   // 兜底：别被随之而来的 scroll 事件关掉
    return true;
  } finally { refreshing = false; }
}
/* ---------- 下拉刷新：橡皮筋阻尼 + 指示器（箭头→翻转→Spinner→对勾）+ 顶部阴影渐变 + 触感反馈 ----------
   状态机 idle → pull → ready → loading → done → idle */
const PULL_MAX = 110, PULL_TRIGGER = 72, PULL_HOLD = 64;
const sleep = ms => new Promise(r => setTimeout(r, ms));
function haptic(p) {                            // 触感反馈（iOS Safari 不支持 vibrate，静默忽略）
  try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) {}
}
function rubber(d) {                             // 非线性橡皮筋：越拉越紧，不会无限拉伸
  return PULL_MAX * (1 - Math.exp(-d / (PULL_MAX * 1.5)));
}
function setPull(px) {                           // 整个页面跟手下拉 / 回弹 + 顶部阴影渐变（alpha 0 → 0.3）
  const el = $('app');
  if (!el) return;
  px = Math.max(0, px);
  el.style.transform = px ? 'translateY(' + px + 'px)' : '';
  const a = Math.min(0.3, px / PULL_MAX * 0.3);
  el.style.boxShadow = px ? '0 ' + Math.round(px / 3) + 'px ' + Math.round(px * 0.9) + 'px rgba(0,0,0,' + a.toFixed(3) + ')' : '';
}
/* 回弹用弹簧而不是 CSS transition：transition 是固定时长的 ease-out，手势中途反向时会被打断重算；
   弹簧从当前位置和速度继续，可中断。阻尼比取 1.0（临界阻尼）—— 不过冲，和 iOS 原生橡皮筋一致。 */
let pullPx = 0, pullV = 0, pullTarget = 0, pullRaf = 0;
const PK = 320, PC = 36;                         // 刚度 / 阻尼（临界阻尼 ζ=1.0，response≈0.35s，零过冲）
function pullSpring(to) {
  pullTarget = to;
  if (RM.matches) { pullPx = to; pullV = 0; pullRaf = 0; setPull(to); return; }   // 减少动效：直接到位
  if (pullRaf) return;
  let last = performance.now();
  const step = t => {
    const dt = Math.min(0.032, (t - last) / 1000 || 0.016); last = t;
    pullV += (-PK * (pullPx - pullTarget) - PC * pullV) * dt;
    pullPx += pullV * dt;
    if (Math.abs(pullPx - pullTarget) < 0.4 && Math.abs(pullV) < 8) {   // 收敛
      pullPx = pullTarget; pullV = 0; pullRaf = 0;
      setPull(pullPx);
      return;
    }
    setPull(pullPx);
    pullRaf = requestAnimationFrame(step);
  };
  pullRaf = requestAnimationFrame(step);
}
function pullHold(px) {                          // 拖拽中：直接跟手，停掉正在跑的弹簧
  if (pullRaf) { cancelAnimationFrame(pullRaf); pullRaf = 0; }
  pullPx = px; pullV = 0; pullTarget = px;
  setPull(px);
}
const PTR_TXT = { pull: '下拉刷新', ready: '松手刷新', loading: '正在刷新…', done: '列表已是最新' };
function setPtr(state, progress) {               // 指示器：顶部细线随进度填充 + 小字写状态
  const el = $('ptr');
  if (!el) return;
  if (progress == null) progress = state === 'idle' ? 0 : 1;   // pull 由调用方传进度，其它状态线满
  el.className = state === 'idle' ? '' : state + ' on';
  const bar = el.querySelector('i'), tx = el.querySelector('span');
  if (bar) bar.style.width = (state === 'idle' ? 0 : progress * 100) + '%';
  if (tx) tx.textContent = PTR_TXT[state] || '';
}
(function () {
  let pullX = 0, pullY = 0, pullT = 0, pulling = false, moved = false, armed = false, locked = false;
  document.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || refreshing) return;
    const tg = e.target;
    if (tg && tg.closest && tg.closest('dialog')) return;
    const w = $('listwrap');
    const inList = tg && tg.closest && tg.closest('#listwrap');
    // 表头整块是「拖拽展开/收起」的拖拽区，不能同时触发下拉刷新（实测两个动画会叠加）
    if (tg && tg.closest && tg.closest('#listhead')) return;
    // 在列表里拉：要求列表在顶部（否则会和列表滚动冲突）；在单词卡等其它区域拉：随时可以
    if (!w || (inList && w.scrollTop > 0) || window.scrollY > 0) return;
    pullX = e.touches[0].clientX; pullY = e.touches[0].clientY; pullT = performance.now();
    pulling = true; moved = false; armed = false; locked = false; pullActive = true;
  }, { passive: true });
  document.addEventListener('touchmove', e => {
    if (!pulling) return;
    const dx = e.touches[0].clientX - pullX;
    const dy = e.touches[0].clientY - pullY;
    if (!locked) {
      // 方向仲裁（业界做法）：等过移动阈值再定方向，横向意图就主动放弃、把手势让给卡片拖动；
      // 累计位移 + 速度双阈值 —— 位移小但甩得快也算横向意图
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      const dt = Math.max(1, performance.now() - pullT);
      const vx = Math.abs(dx) / dt, vy = Math.abs(dy) / dt;
      if (Math.abs(dx) > Math.abs(dy) || vx > vy * 1.5) { pulling = false; pullActive = false; return; }
      locked = true;
    }
    if (dy <= 0) { if (moved) { pullSpring(0); setPtr('idle'); moved = false; armed = false; } return; }
    moved = true;
    const px = rubber(dy);                                   // 橡皮筋位移
    pullHold(px);
    const p = Math.min(1, px / PULL_TRIGGER);                // 阈值进度 0~1
    if (px > PULL_TRIGGER && !armed) {                       // 过阈值：线填满 + 主题色 + 轻震
      armed = true; setPtr('ready'); haptic(12);
    } else if (px <= PULL_TRIGGER && armed) {
      armed = false; setPtr('pull', p);
    } else if (!armed) setPtr('pull', p);
  }, { passive: true });
  // touchcancel：手势被系统打断（Android 边缘返回、下拉通知栏、来电）时必须收起，
  // 否则页面会卡在下拉状态、pullActive 一直为 true（列表滚动也不再打断自动跟随）。与 touchend 的 !go 分支等价。
  document.addEventListener('touchcancel', () => {
    if (!pulling) return;
    pulling = false; pullActive = false; locked = false; armed = false; moved = false;
    pullSpring(0); setPtr('idle');
  }, { passive: true });
  document.addEventListener('touchend', async () => {
    if (!pulling) return;
    pulling = false; pullActive = false; locked = false;
    const go = armed; armed = false; moved = false;
    if (!go) { pullSpring(0); setPtr('idle'); return; }       // 没到阈值：弹簧收起
    pullSpring(PULL_HOLD);                                   // 回弹到保持位，指示器在露出的空间里转
    setPtr('loading');
    const ok = await refreshList(true);
    if (ok === false) { pullSpring(0); setPtr('idle'); return; }   // 失败：不打对勾（原来会误导用户）
    setPtr('done'); haptic([8, 40, 8]);                      // 完成：对勾 + 双震
    await sleep(700);
    pullSpring(0); setPtr('idle');
  }, { passive: true });
})();

/* ---------- 列表展开：拖表头 / 点表头在「默认」与「展开」两档间切换 ----------
   展开 = 卡片堆叠收起（--h 写 0），列表占满。默认高度存在 CSS 变量 --h0（336 / 小屏 292）。
   把手用 pointer 事件：6px 以内算点击（直接切换），超过则跟手调整高度，松手按「位移 >80px 或速度 < -0.5px/ms」吸附档位。 */
let tallOn = false;
function setTall(on) {
  tallOn = on;
  const st = $('stackwrap'), g = $('grab');
  if (!st) return;
  if (on) { st.style.setProperty('--h', '0px'); st.classList.add('clip'); }
  else {
    st.style.removeProperty('--h');
    setTimeout(() => { if (!tallOn) st.classList.remove('clip'); }, 300);   // 等高度过渡完再放开裁剪，否则左滑飞出的卡片会被裁掉
    setTimeout(() => { try { scrollToNext(); } catch (e) {} }, 320);        // 收起后重新定位在播词
  }
  if (g) g.setAttribute('aria-expanded', String(on));
}
(function () {
  const head = $('listhead'), grab = $('grab'), stack = $('stackwrap');
  if (!head || !grab || !stack) return;
  const h0Default = () => parseFloat(getComputedStyle(stack).getPropertyValue('--h0')) || 336;
  let dragging = false, moved = false, y0 = 0, h0 = 0, t0 = 0;
  // 整个表头都是拖拽区（把手线只是视觉提示），但筛选按钮要保持可点
  head.addEventListener('pointerdown', e => {
    if (e.target && e.target.closest && e.target.closest('button')) return;
    dragging = true; moved = false;
    y0 = e.clientY; t0 = performance.now();
    h0 = stack.getBoundingClientRect().height;
    stack.classList.add('dragging', 'clip');
    head.classList.add('dragging');                    // 拖拽反馈：把手线变深（松手即恢复，不会粘住）
    try { head.setPointerCapture(e.pointerId); } catch (x) {}
  });
  head.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dy = e.clientY - y0;
    if (!moved && Math.abs(dy) < 6) return;                  // 6px 以内算点击
    moved = true;
    const top = h0Default();
    stack.style.setProperty('--h', Math.max(0, Math.min(top, h0 + dy)) + 'px');   // 往上拖 → 卡片变矮 → 列表变长
  });
  const end = e => {
    if (!dragging) return;
    dragging = false;
    stack.classList.remove('dragging');
    head.classList.remove('dragging');
    if (!moved) { setTall(!tallOn); return; }               // 点击：直接切换
    const dy = (e.clientY || y0) - y0;
    const v = dy / Math.max(1, performance.now() - t0);
    setTall(Math.abs(dy) > 80 ? dy < 0 : v < -0.5);          // 位移过 80px 或甩动够快
  };
  head.addEventListener('pointerup', end);
  head.addEventListener('pointercancel', end);
  grab.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTall(!tallOn); }
  });
})();

/* ---------- 列表底部橡皮筋：自实现（表头不参与） ----------
   CSS 用 overscroll-behavior:none 关掉了原生回弹（原生会把 sticky 表头一起带出去弹动）。
   这里补一个只驱动 #list 内容的：#listhead / #listfade 都在 #list 外面，天然不受影响。

   两个坑：
   1. 不能用 scrollTop+clientHeight >= scrollHeight 判断到底 —— scrollHeight 含 #list 的 padding 和 subpixel
      累加，实测差 3px，判定会在 true/false 之间跳。
   2. 不能用「手指位移 − 列表滚动量」算越界 —— iOS 的滚动由合成器线程异步处理，touchmove handler 里读到的
      scrollTop 可能是上一帧的值，越界量会抖动；列表没滚完就误判成到底。
   所以在 touchstart 时探测真实的最大 scrollTop（同步写入，浏览器还没渲染，不会闪）。 */
(function () {
  const wrap = $('listwrap'), list = $('list');
  if (!wrap || !list) return;
  const C = 0.55, K = 320, CD = 36;            // iOS 阻尼常数 / 弹簧刚度 / 阻尼（ζ=1.0，零过冲）
  let x0 = 0, y0 = 0, maxScroll = 0, active = false, decided = false, px = 0, v = 0, raf = 0;

  const rubber = x => {                         // 越拉越紧，趋近容器高度
    const dim = wrap.clientHeight || 1;
    return (1 - 1 / (x * C / dim + 1)) * dim;
  };
  // 方向：手指往上拉 → 内容继续往上移（translateY 负值）、露出底部空白。
  // 写反成正值的话，内容往下掉但顶部被 sticky 表头挡住、底部移出容器，视觉上等于没动。
  const paint = () => { list.style.transform = px ? 'translateY(' + (-px).toFixed(2) + 'px)' : ''; };
  function spring(to) {
    if (RM.matches) { px = to; v = 0; raf = 0; paint(); return; }   // 减少动效：直接到位
    if (raf) return;
    let last = performance.now();
    const step = t => {
      const dt = Math.min(0.032, (t - last) / 1000 || 0.016); last = t;
      v += (-K * (px - to) - CD * v) * dt;
      px += v * dt;
      if (Math.abs(px - to) < 0.4 && Math.abs(v) < 8) { px = to; v = 0; raf = 0; paint(); return; }
      paint();
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  wrap.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }   // 回弹途中再抓：从当前姿态接手，不跳
    try { cancelGlide(); } catch (x) {}                 // 探测前先停掉自动滚动，否则会被它覆盖
    const keep = wrap.scrollTop;
    wrap.scrollTop = 1e7;
    maxScroll = wrap.scrollTop;                         // 探测真实最大 scrollTop
    wrap.scrollTop = keep;
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY;
    active = true; decided = false; v = 0;
  }, { passive: true });

  wrap.addEventListener('touchmove', e => {
    if (!active) return;
    const cx = e.touches[0].clientX, cy = e.touches[0].clientY;
    if (!decided) {
      if (Math.abs(cx - x0) < 8 && Math.abs(cy - y0) < 8) return;
      decided = true;
      if (Math.abs(cx - x0) > Math.abs(cy - y0)) { active = false; return; }   // 横向意图不管
    }
    const over = y0 - cy;                               // 手指累计上拉距离
    if (over > 0 && wrap.scrollTop >= maxScroll - 1) {  // 到底了还在往上拉 → 越界
      px = rubber(over); v = 0; paint();
    } else if (px) { spring(0); }
  }, { passive: true });

  const end = () => {
    if (!active) return;
    active = false;
    if (px) spring(0);
  };
  wrap.addEventListener('touchend', end, { passive: true });
  wrap.addEventListener('touchcancel', end, { passive: true });
})();

/* ---------- 启动兜底：出错时把原因显示在页面上（不要留白屏）；从后台/灵动岛回到前台且清单没加载时自动重试 ---------- */
window.addEventListener('error', e => { try { status('页面出错（' + APP_VERSION + '）：' + (e.message || '未知错误'), true); } catch (x) {} });
window.addEventListener('unhandledrejection', e => { try { status('加载出错：' + ((e.reason && e.reason.message) || e.reason || '未知错误'), true); } catch (x) {} });
/* 启动后预热当前词的音频（只下载不播放）。
   冷启动实测「点播放 → 出声」要 3092ms：导航→DCL 1012ms、appReady 1422ms、首个 mp3 到达 1703ms。
   预热把音频下载挪到用户看首屏的那 1 秒里，点播放时片段已在缓存。
   延迟 1.2 秒启动，避免和首屏渲染抢资源；每个片段只下一次（getBuf 有 in-flight 去重）。 */
let warmTimer = 0;
function warmAudio() {
  clearTimeout(warmTimer);
  warmTimer = setTimeout(() => {
    try {
      if (!M || !curId || document.hidden) return;
      const plan = planUnits(curId);
      if (!plan) return;
      const seen = new Set();
      for (const x of plan.seq) {
        if (seen.has(x.h)) continue;
        seen.add(x.h);
        getBuf(x.h).catch(() => {});          // 失败静默：真正播放时 fill 会重试并走错误态
      }
    } catch (e) { /* 预热失败不影响播放 */ }
  }, 1200);
}
function ensureLoaded() { fixViewport(); if (!M) loadManifest(); else { bootDone(); warmAudio(); } }
document.addEventListener('visibilitychange', () => { if (!document.hidden) ensureLoaded(); });
window.addEventListener('pageshow', ensureLoaded);
window.addEventListener('focus', ensureLoaded);
window.addEventListener('resize', fixViewport);
// 首帧视口异常时兜底校正，启动层移除（布局正常）后停掉 —— 原来这条 1Hz 定时器从启动跑到页面销毁，
// 后台/锁屏播放时每秒唤醒一次主线程做强制布局，纯烧电。
let vpTimer = setInterval(() => {
  fixViewport(); bootDone();
  if (!document.getElementById('boot')) { clearInterval(vpTimer); vpTimer = 0; }
}, 1000);

/* ---------- 启动 ---------- */
initSettings();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
// 打开/刷新时按上次状态：上次在播就从上次位置续播，上次停着就只定位不播
loadManifest().then(() => {
  if (!M || !curId || E.started) return;
  const wasPlaying = !!store.get('playing', false);
  E.start(curId, !!(S.resumeState && wasPlaying)).then(updateProg).catch(() => {});
});
