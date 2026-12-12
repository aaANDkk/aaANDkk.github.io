'use strict';
  const qText = (text, ...values) => window.QureI18n ? window.QureI18n.t(text, ...values) : text.replace(/\{(\d+)\}/g, (_, index) => String(values[index] ?? ''));

// SVGs always come from the source repository, never a bundled snapshot.
const REPO = 'aaANDkk/Qure_Style_SVG';
const BRANCH = 'main';
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`;
const CDN = `https://fastly.jsdelivr.net/gh/${REPO}@${BRANCH}/`;
const WORKER_TREE_URL = 'https://visit-counter.kyleqin0603.workers.dev/qure-tree';
const INTERVAL = 5 * 60 * 1000;
const PAGE_SIZE = 84;
const CACHE_STATE_KEY = 'qure-refresh-cache-v3';
const CACHE_BUST_TTL = 12 * 60 * 60 * 1000;
const AUTO_REFRESH_KEY = 'qure-auto-refresh-v1';
const AUTO_REFRESH_TTL = 7 * 24 * 60 * 60 * 1000;
const $ = id => document.getElementById(id);
const state = { icons: [], category: 'all', query: '', sort: 'az', limit: PAGE_SIZE, current: null, busy: false, synced: 0, cacheBust: 0 };
let toastTimer;
let firstGridRender = true;
let lastAutoRefreshAt = 0;
const labelCache = new Map();
const view = { x: 0, y: 0, pointers: new Map() };
let dataVersion = 0;
let labelVersion = 0;
let cachedFilterKey = '';
let cachedFiltered = [];
let renderedKey = '';
let renderedCount = 0;

function treeSignature(icons) {
  let hash = 2166136261;
  for (const icon of icons) {
    const token = `${icon.path}:${icon.sha || ''}`;
    for (let i = 0; i < token.length; i++) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
  }
  return `${icons.length}:${(hash >>> 0).toString(36)}`;
}
function readRefreshCache() {
  try {
    const raw = localStorage.getItem(CACHE_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.bustAt !== 'number' || Date.now() - parsed.bustAt > CACHE_BUST_TTL) return null;
    return parsed;
  } catch { return null; }
}
function writeRefreshCache(bustAt, icons, staleSig = '') {
  if (!bustAt || !icons.length) return;
  const compact = icons.map(icon => [icon.path, icon.sha || '']);
  const labels = labelCache.size ? [...labelCache.entries()] : undefined;
  try {
    localStorage.setItem(CACHE_STATE_KEY, JSON.stringify({ bustAt, staleSig, icons: compact, labels }));
  } catch {
    try { localStorage.setItem(CACHE_STATE_KEY, JSON.stringify({ bustAt, staleSig, icons: compact })); }
    catch {
      try { localStorage.setItem(CACHE_STATE_KEY, JSON.stringify({ bustAt, staleSig })); } catch {}
    }
  }
}
function readAutoRefreshAt() {
  try {
    const raw = localStorage.getItem(AUTO_REFRESH_KEY);
    if (raw !== null) {
      const ts = Number(raw);
      if (Number.isFinite(ts) && ts > 0) return ts;
    }
    const cacheRaw = localStorage.getItem(CACHE_STATE_KEY);
    if (cacheRaw) {
      const parsed = JSON.parse(cacheRaw);
      if (parsed && typeof parsed.bustAt === 'number' && parsed.bustAt > 0) return parsed.bustAt;
    }
    return 0;
  } catch { return null; }
}
function writeAutoRefreshAt(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return;
  lastAutoRefreshAt = Math.max(lastAutoRefreshAt, ts);
  try { localStorage.setItem(AUTO_REFRESH_KEY, String(ts)); } catch {}
}
function isAutoRefreshDue(now = Date.now()) {
  const stored = readAutoRefreshAt();
  if (stored === null) return false;
  const latest = Math.max(stored, lastAutoRefreshAt);
  if (!latest) {
    writeAutoRefreshAt(now);
    return false;
  }
  return now - latest >= AUTO_REFRESH_TTL;
}

function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('visible'), 3200);
}
function makeIcon(path, revision = '') {
  const match = /^icon\/svg\/(common|flag)\/([^/]+)\.svg$/i.exec(path);
  if (!match) return null;
  const folder = match[1].toLowerCase();
  const name = match[2];
  const category = folder === 'flag'
    ? (/^circle_/i.test(name) ? 'circle-flag' : /^square_/i.test(name) ? 'square-flag' : 'flag')
    : folder;
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  const url = RAW + encoded;
  const image = state.cacheBust
    ? `${RAW}${encoded}?v=${encodeURIComponent(revision)}&t=${state.cacheBust}`
    : `${CDN}${encoded}?v=${encodeURIComponent(revision)}`;
  // Every icon ships a 288 x 288 PNG twin at the same relative path under icon/png/.
  const pngPath = path.replace(/^icon\/svg\//i, 'icon/png/').replace(/\.svg$/i, '.png');
  const pngEncoded = pngPath.split('/').map(encodeURIComponent).join('/');
  const pngUrl = RAW + pngEncoded;
  const pngImage = state.cacheBust ? `${RAW}${pngEncoded}?t=${state.cacheBust}` : `${CDN}${pngEncoded}`;
  return { path, sha: revision, name, label: labelCache.get(path), category, url, image, pngPath, pngUrl, pngImage };
}
function categoryLabel(category) {
  if (category === 'circle-flag') return qText('CIRCULAR FLAGS / 圆形旗帜');
  if (category === 'square-flag') return qText('SQUARE FLAGS / 方形旗帜');
  if (category === 'flag') return qText('RECTANGULAR FLAGS / 矩形旗帜');
  return qText('BRANDS & SERVICES / 品牌与服务');
}
function request(url, timeout = 18000) {
  return fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeout) }).then(response => {
    if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? qText('请求频率受限，请稍后重试。') : qText('图标源返回 {0}。', response.status));
    return response.json();
  });
}
function parseTreeIcons(tree) {
  if (!tree || tree.truncated || !Array.isArray(tree.tree)) throw new Error(qText('图标目录不完整。'));
  const icons = tree.tree.filter(x => x.type === 'blob').map(x => makeIcon(x.path, x.sha)).filter(Boolean);
  if (!icons.length) throw new Error(qText('图标目录为空。'));
  const syncedAt = Number(tree.syncedAt);
  return { icons, fallback: false, syncedAt: Number.isFinite(syncedAt) && syncedAt > 0 ? syncedAt : null };
}
async function getIcons(bustCache = false, persisted = null) {
  const githubTreeUrl = `https://api.github.com/repos/${REPO}/git/trees/${BRANCH}?recursive=1`;
  const preferDirect = bustCache || Boolean(persisted?.bustAt);
  if (preferDirect) {
    try {
      return parseTreeIcons(await request(githubTreeUrl, 12000));
    } catch {
      /* Fall back to Worker cache or manifest when GitHub API is rate-limited or unreachable. */
    }
    try {
      const workerResult = parseTreeIcons(await request(`${WORKER_TREE_URL}?t=${Date.now()}`, 6000));
      if (persisted?.staleSig && persisted.icons?.length && treeSignature(workerResult.icons) === persisted.staleSig) {
        const cached = persisted.icons.map(([path, sha]) => makeIcon(path, sha)).filter(Boolean);
        if (cached.length) return { icons: cached, fallback: false, syncedAt: persisted.bustAt };
      }
      return workerResult;
    } catch {
      /* Continue to subscription manifest fallback. */
    }
  } else {
    try {
      return parseTreeIcons(await request(WORKER_TREE_URL, 6000));
    } catch {
      /* Fall back to GitHub API when the Worker cache endpoint is unavailable. */
    }
    try {
      return parseTreeIcons(await request(githubTreeUrl));
    } catch {
      /* Continue to subscription manifest fallback. */
    }
  }
  // The public subscription manifest avoids GitHub API rate limits.
  const manifest = await request(`${RAW}Other/Qure-Style-SVG.json?t=${Date.now()}`);
  if (!Array.isArray(manifest.icons)) throw new Error(qText('订阅清单中没有有效图标。'));
  const stamp = Date.now();
  const icons = manifest.icons.map(item => {
    if (typeof item.url !== 'string' || !item.url.startsWith(RAW)) return null;
    try { return makeIcon(decodeURIComponent(item.url.slice(RAW.length).split('?')[0]), stamp); }
    catch { return null; }
  }).filter(Boolean);
  if (!icons.length) throw new Error(qText('订阅清单中没有有效图标。'));
  return { icons, fallback: true };
}
async function clearBrowserCaches() {
  if (typeof caches === 'undefined' || typeof caches.keys !== 'function') return;
  try {
    const keys = await caches.keys();
    await Promise.all(keys.map(key => caches.delete(key)));
  } catch {}
}
async function sync(manual = false, bustCache = false) {
  if (state.busy) return;
  state.busy = true;
  const refreshBtn = $('refresh-cache');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.classList.toggle('is-spinning', true);
    refreshBtn.setAttribute('aria-busy', 'true');
  }
  $('retry').disabled = true;
  $('sync-label').textContent = bustCache ? qText('正在刷新缓存…') : qText('正在同步…');
  const persisted = bustCache ? null : readRefreshCache();
  const previousBust = state.cacheBust;
  const previousSig = state.icons.length ? treeSignature(state.icons) : '';
  if (bustCache) {
    state.cacheBust = Date.now();
    labelsLoaded = false;
    labelCache.clear();
    await clearBrowserCaches();
  } else if (persisted?.bustAt) {
    state.cacheBust = persisted.bustAt;
    if (Array.isArray(persisted.labels)) {
      for (const [path, label] of persisted.labels) {
        if (!labelCache.has(path)) labelCache.set(path, label);
      }
    }
    if (!state.icons.length && Array.isArray(persisted.icons) && persisted.icons.length) {
      const hydrated = persisted.icons.map(([path, sha]) => makeIcon(path, sha)).filter(Boolean);
      if (hydrated.length) {
        state.icons = hydrated;
        dataVersion++;
        $('all-count').textContent = state.icons.length.toLocaleString();
        render();
        refreshFeatured(true);
      }
    }
  }
  if (!state.icons.length) {
    $('status').textContent = qText('正在获取最新图标…');
    $('grid').replaceChildren(...Array.from({length: 21}, () => { const item = document.createElement('div'); item.className = 'skeleton'; return item; }));
  }
  $('grid').setAttribute('aria-busy', 'true');
  try {
    const result = await getIcons(bustCache, persisted);
    state.icons = [...new Map(result.icons.map(icon => [icon.path, icon])).values()];
    dataVersion++;
    state.synced = Date.now();
    if (state.cacheBust) {
      const nextSig = treeSignature(state.icons);
      const staleSig = bustCache
        ? (previousSig && previousSig !== nextSig ? previousSig : readRefreshCache()?.staleSig || '')
        : (persisted?.staleSig || '');
      writeRefreshCache(state.cacheBust, state.icons, staleSig);
      if (bustCache) writeAutoRefreshAt(state.cacheBust);
    }
    $('error').hidden = true;
    $('all-count').textContent = state.icons.length.toLocaleString();
    const syncTime = result.syncedAt ? new Date(result.syncedAt) : new Date();
    $('sync-label').textContent = result.fallback ? qText('订阅清单 · 备用连接') : qText('已同步 {0}', syncTime.toLocaleTimeString(window.QureI18n?.language === 'en' ? 'en-GB' : 'zh-CN', {hour:'2-digit',minute:'2-digit'}));
    render();
    refreshFeatured(bustCache || Boolean(state.cacheBust));
    document.dispatchEvent(new Event('qure-icons-updated'));
    loadLabels(bustCache);
    if (state.current) {
      const updated = state.icons.find(icon => icon.path === state.current.path);
      if (updated) { state.current = updated; $('preview-image').src = updated.image; }
    }
    if (bustCache) {
      if (manual) toast(result.fallback ? qText('已跳过缓存并从订阅清单刷新。') : qText('缓存已刷新，已加载最新图标。'));
      else toast(result.fallback ? qText('已自动跳过缓存并从订阅清单刷新。') : qText('已自动刷新缓存，已加载最新图标。'));
    } else if (manual) toast(result.fallback ? qText('已从订阅清单刷新；新增图标以清单更新为准。') : qText('已经是图标库的最新版本。'));
  } catch (error) {
    if (bustCache) state.cacheBust = previousBust;
    $('error').hidden = false;
    $('error-message').textContent = qText('请检查到 GitHub 和原始素材服务器的网络连接。{0}', error.message || qText('连接超时。'));
    $('sync-label').textContent = qText('连接未完成');
    if (state.icons.length) { render(); $('status').textContent += qText(' · 更新失败，保留本次已加载列表'); }
    else { $('grid').replaceChildren(); $('status').textContent = qText('未加载图标'); }
    if (manual && bustCache) toast(qText('刷新缓存失败，请检查网络连接。'));
  } finally {
    state.busy = false;
    $('grid').setAttribute('aria-busy', 'false');
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('is-spinning');
      refreshBtn.setAttribute('aria-busy', 'false');
    }
    $('retry').disabled = false;
  }
}
function currentFilterKey() {
  return `${dataVersion}|${state.category}|${state.query}|${state.sort}|${state.query.trim() ? labelVersion : 0}`;
}
const CATEGORY_ORDER = { common: 0, flag: 1, 'square-flag': 2, 'circle-flag': 3 };
function filtered() {
  const key = currentFilterKey();
  if (key === cachedFilterKey) return cachedFiltered;
  const words = state.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  cachedFiltered = state.icons.filter(icon => {
    if (state.category !== 'all' && icon.category !== state.category) return false;
    const tags = icon.category === 'circle-flag'
      ? '圆形 旗帜 地区 国家 circle flag'
      : icon.category === 'square-flag'
        ? '方形 旗帜 地区 国家 square flag'
        : icon.category === 'flag'
          ? '矩形 旗帜 地区 国家 rect flag'
          : '品牌 服务';
    return words.every(word => `${icon.name} ${icon.label || ''} ${tags}`.toLowerCase().includes(word));
  }).sort((a,b) => (state.sort === 'za' ? -1 : 1) * (
    a.name.localeCompare(b.name, 'en', {numeric:true}) ||
    (CATEGORY_ORDER[a.category] ?? 9) - (CATEGORY_ORDER[b.category] ?? 9)
  ));
  cachedFilterKey = key;
  return cachedFiltered;
}
let labelsLoaded = false;
async function loadLabels(bustCache = false) {
  if (labelsLoaded && !bustCache) return;
  const bust = bustCache || Boolean(state.cacheBust);
  const suffix = bust ? `?t=${state.cacheBust || Date.now()}` : '';
  const results = await Promise.allSettled(['common', 'flag'].map(async category => {
    const response = await fetch(`${RAW}icon/svg/${category}/README.md${suffix}`, {cache: bust ? 'no-store' : 'no-cache', signal:AbortSignal.timeout(12000)});
    if (!response.ok) throw new Error(qText('名称索引不可用'));
    const text = await response.text();
    const labels = new Map();
    for (const match of text.matchAll(/<img\s+src="([^"\n]+\.svg)"[^>]*\salt="([^"\n]+)"/g)) {
      try {
        const file = decodeURIComponent(match[1]);
        labels.set(`icon/svg/${category}/${file}`, match[2]);
        if (category === 'flag' && !/^(circle|square)_/i.test(file)) {
          labels.set(`icon/svg/flag/Square_${file}`, match[2]);
          labels.set(`icon/svg/flag/Circle_${file}`, match[2]);
        }
      } catch {}
    }
    return labels;
  }));
  labelsLoaded = results.every(result => result.status === 'fulfilled');
  for (const result of results) if (result.status === 'fulfilled') {
    for (const [path, label] of result.value) labelCache.set(path, label);
    for (const icon of state.icons) icon.label = result.value.get(icon.path) || icon.label;
  }
  labelVersion++;
  if (state.cacheBust && state.icons.length) {
    const existing = readRefreshCache();
    writeRefreshCache(state.cacheBust, state.icons, existing?.staleSig || '');
  }
  if (state.query) render();
  document.dispatchEvent(new Event('qure-icons-updated'));
}
function createIconCard(icon, index, animate) {
  const card = document.createElement('article'); card.className = 'icon-card';
  if (animate) card.style.animationDelay = `${Math.min(index % PAGE_SIZE, 20) * 16}ms`;
  else card.style.animation = 'none';
  const open = document.createElement('button'); open.className = 'icon-open'; open.type = 'button'; open.setAttribute('aria-label', qText('放大查看 {0}', icon.name));
  const img = document.createElement('img'); img.src = icon.image; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.width = 57; img.height = 57;
  img.onerror = () => {
    if (!img.dataset.fallback && img.src !== icon.url) { img.dataset.fallback = '1'; img.src = icon.url; return; }
    const failed = document.createElement('span'); failed.className = 'image-failed'; failed.textContent = qText('加载失败'); img.replaceWith(failed);
  };
  const name = document.createElement('span'); name.className = 'icon-name'; name.textContent = icon.name.replace(/_/g,' '); name.title = icon.label ? `${icon.label} · ${icon.name}` : icon.name;
  open.append(img, name); open.onclick = () => showPreview(icon);
  card.append(open);
  return card;
}
function render(appendOnly = false) {
  const animate = firstGridRender;
  firstGridRender = false;
  const icons = filtered();
  const visible = icons.slice(0, state.limit);
  const grid = $('grid');
  const canAppend = appendOnly && renderedKey === cachedFilterKey && renderedCount > 0 && renderedCount <= visible.length && grid.children.length === renderedCount;
  if (canAppend) {
    if (visible.length > renderedCount) {
      const fragment = document.createDocumentFragment();
      for (let i = renderedCount; i < visible.length; i++) fragment.append(createIconCard(visible[i], i, false));
      grid.append(fragment);
      renderedCount = visible.length;
    }
  } else {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < visible.length; i++) fragment.append(createIconCard(visible[i], i, animate));
    grid.replaceChildren(fragment);
    renderedKey = cachedFilterKey;
    renderedCount = visible.length;
  }
  $('empty').hidden = Boolean(icons.length) || !state.icons.length;
  $('more').hidden = icons.length <= state.limit;
  $('status').textContent = qText('找到 {0} 枚图标{1}', icons.length.toLocaleString(), icons.length > state.limit ? qText(' · 已展示 {0} 枚', state.limit) : '');
    $('empty').querySelector('h3').textContent = qText('还没有找到这枚图标');
    $('empty').querySelector('p').textContent = qText('试试其他名称，或切换分类。');
}
function featureFolder(group) {
  return group === 'flag' || group === 'square-flag' || group === 'circle-flag' ? 'flag' : (group || 'common');
}
function findFeatureIcon(img) {
  const target = `icon/svg/${featureFolder(img.dataset.group)}/${img.dataset.feature}.svg`.toLowerCase();
  return state.icons.find(i => i.path.toLowerCase() === target);
}
function refreshFeatured(force = false) {
  document.querySelectorAll('[data-feature]').forEach(img => {
    if (!force && img.dataset.preloaded === 'true') return;
    const icon = findFeatureIcon(img);
    if (icon) img.src = icon.image;
  });
}
function showPreview(icon) {
  view.pointers.clear();
  state.current = icon;
  $('preview-title').textContent = icon.name.replace(/_/g,' ');
  $('preview-category').textContent = categoryLabel(icon.category);
  $('preview-path').textContent = icon.path;
  $('preview-image').alt = icon.label || icon.name;
  $('preview-image').hidden = false;
  $('preview-image-error').hidden = true;
  delete $('preview-image').dataset.fallback;
  $('preview-image').src = icon.image;
  $('source-link').href = `https://github.com/${REPO}/blob/${BRANCH}/${icon.path.split('/').map(encodeURIComponent).join('/')}`;
  $('png-open').href = icon.pngUrl;
  $('preview-png').dataset.fallback = '';
  $('preview-png').src = icon.pngImage;
  const list = filtered();
  const index = list.findIndex(item => item.path === icon.path);
  $('preview-position').textContent = index < 0 ? qText('精选图标') : `${index + 1} / ${list.length}`;
  $('previous').disabled = $('next').disabled = list.length < 2;
  if (typeof $('preview-image').animate === 'function' && !reducedMotion()) $('preview-image').animate([{opacity:0},{opacity:1}],{duration:240});
  if (!$('preview').open) $('preview').showModal();
  // Fit after the dialog is laid out, otherwise the stage measures 0 on first open.
  resetView();
}
function setZoom() {
  const size = Math.max(48, Math.min(1024, Number($('zoom').value) || 180));
  $('zoom').value = size;
  $('preview-image').style.width = `${size}px`;
  $('preview-image').style.height = `${size}px`;
  $('zoom-value').textContent = `${size}px`;
  applyPan();
}
function applyPan() { $('preview-image').style.transform = `translate(${view.x}px, ${view.y}px)`; }
// Default to the largest square that clears the stage edge, so nothing is clipped on small screens.
function fitZoomSize() {
  const rect = $('preview-stage').getBoundingClientRect();
  if (!rect.width || !rect.height) return 180;
  // Portrait layouts have a taller stage, so let the icon fill more of it.
  const cap = typeof matchMedia === 'function' && matchMedia('(max-width: 640px)').matches ? 240 : 180;
  return Math.max(48, Math.min(cap, Math.floor(Math.min(rect.width, rect.height) - 36)));
}
function resetView() { view.x = view.y = 0; $('zoom').value = fitZoomSize(); setZoom(); }
function zoomAt(size, anchor = {x:0, y:0}) {
  const previous = Math.max(48,Math.min(1024,Number($('zoom').value) || 180));
  const next = Math.max(48, Math.min(1024, Math.round(size)));
  const ratio = next / previous;
  view.x = anchor.x - (anchor.x - view.x) * ratio;
  view.y = anchor.y - (anchor.y - view.y) * ratio;
  $('zoom').value = next; setZoom();
}
function canvasPoint(x, y) {
  const rect = $('preview-stage').getBoundingClientRect();
  return {x:x - rect.left - rect.width / 2, y:y - rect.top - rect.height / 2};
}
function stepPreview(direction) {
  const list = filtered();
  if (!list.length) return;
  const index = list.findIndex(icon => icon.path === state.current?.path);
  showPreview(list[(index + direction + list.length) % list.length]);
}
function reducedMotion() { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; }
function installCanvas() {
  const stage = $('preview-stage');
  stage.addEventListener('wheel', event => {
    event.preventDefault();
    zoomAt(Number($('zoom').value) * Math.exp(-Math.max(-80, Math.min(80, event.deltaY)) * .008), canvasPoint(event.clientX, event.clientY));
  }, {passive:false});
  stage.addEventListener('dblclick', resetView);
  stage.addEventListener('pointerdown', event => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    view.pointers.set(event.pointerId, {x:event.clientX, y:event.clientY});
    stage.classList.add('dragging');
    stage.focus({preventScroll:true});
  });
  stage.addEventListener('pointermove', event => {
    if (!view.pointers.has(event.pointerId)) return;
    const before = [...view.pointers.values()];
    const old = view.pointers.get(event.pointerId);
    view.pointers.set(event.pointerId, {x:event.clientX,y:event.clientY});
    const after = [...view.pointers.values()];
    if (before.length === 1) { view.x += event.clientX - old.x; view.y += event.clientY - old.y; }
    else if (before.length === 2) {
      const midpoint = points => ({x:(points[0].x+points[1].x)/2,y:(points[0].y+points[1].y)/2});
      const distance = points => Math.hypot(points[0].x-points[1].x,points[0].y-points[1].y);
      const prevMid = midpoint(before), nextMid = midpoint(after), prevDistance = distance(before);
      if (prevDistance > 1) zoomAt(Number($('zoom').value) * distance(after) / prevDistance, canvasPoint(prevMid.x,prevMid.y));
      view.x += nextMid.x - prevMid.x; view.y += nextMid.y - prevMid.y;
    }
    applyPan();
  });
  for (const type of ['pointerup','pointercancel','lostpointercapture']) stage.addEventListener(type, event => {
    view.pointers.delete(event.pointerId);
    if (!view.pointers.size) stage.classList.remove('dragging');
  });
  $('preview').addEventListener('close', () => { view.pointers.clear(); stage.classList.remove('dragging'); });
}
async function copyText(value, success) {
  try { await navigator.clipboard.writeText(value); toast(success); }
  catch { toast(qText('浏览器未允许复制，请检查剪贴板权限。')); }
}
async function copySvg() {
  if (!state.current) return;
  $('copy-svg').disabled = true;
  try {
    const response = await fetch(state.current.image,{signal:AbortSignal.timeout(18000)});
    if (!response.ok) throw new Error(qText('下载失败'));
    await copyText(await response.text(),qText('SVG 源码已复制。'));
  } catch { toast(qText('源码获取失败，请检查网络后重试。')); }
  finally { $('copy-svg').disabled = false; }
}
async function copyLink() {
  if (!state.current) return;
  try { await navigator.clipboard.writeText(state.current.url); toast(qText('链接已复制，可直接用于配置文件。')); }
  catch { toast(qText('浏览器未允许复制，请手动复制下面的链接。')); $('preview-path').textContent = state.current.url; const range = document.createRange(); range.selectNodeContents($('preview-path')); const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range); }
}
async function download() {
  if (!state.current) return;
  const icon = state.current;
  $('download').disabled = true;
  try {
    const response = await fetch(icon.image, {signal:AbortSignal.timeout(18000)});
    if (!response.ok) throw new Error(qText('下载失败'));
    const blob = new Blob([await response.text()], {type:'image/svg+xml'});
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${icon.name}.svg`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(qText('SVG 已准备下载。'));
  } catch { toast(qText('下载失败，请检查网络后重试。')); }
  finally { $('download').disabled = false; }
}
async function copyPngLink() {
  if (!state.current) return;
  try { await navigator.clipboard.writeText(state.current.pngUrl); toast(qText('PNG 链接已复制，可直接使用。')); }
  catch { toast(qText('浏览器未允许复制，请手动复制 PNG 链接。')); }
}
async function downloadPng() {
  if (!state.current) return;
  const icon = state.current;
  $('download-png').disabled = true;
  try {
    let response = await fetch(icon.pngImage, {signal:AbortSignal.timeout(18000)});
    if (!response.ok) response = await fetch(icon.pngUrl, {signal:AbortSignal.timeout(18000)});
    if (!response.ok) throw new Error(qText('下载失败'));
    const blob = await response.blob();
    const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = `${icon.name}.png`; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(qText('PNG 已准备下载。'));
  } catch { toast(qText('下载失败，请检查网络后重试。')); }
  finally { $('download-png').disabled = false; }
}
function changeCategory(category) {
  if (state.category === category) return;
  const position = {left:window.scrollX, top:window.scrollY};
  state.category = category; state.limit = PAGE_SIZE;
  document.querySelectorAll('[data-category]').forEach(tab => { const active = tab.dataset.category === category; tab.classList.toggle('active',active); tab.setAttribute('aria-pressed',String(active)); });
  render();
  // Suppress layout anchoring and any pending CSS smooth-scroll for this update.
  const restore = () => window.scrollTo({...position,behavior:'instant'});
  restore();
  requestAnimationFrame(restore);
}
document.querySelectorAll('[data-category]').forEach(button => button.onclick = () => {
  if (state.category === button.dataset.category) return;
  changeCategory(button.dataset.category);
});
document.querySelectorAll('[data-bg]').forEach(button => button.onclick = () => {
  $('preview-stage').dataset.bg = button.dataset.bg;
  document.querySelectorAll('[data-bg]').forEach(b => { b.classList.toggle('selected', b === button); b.setAttribute('aria-pressed', String(b === button)); });
});
$('search').oninput = event => { state.query = event.target.value; state.limit = PAGE_SIZE; render(); };
$('sort').onchange = event => { state.sort = event.target.value; render(); };
$('retry').onclick = () => sync(true);
if ($('refresh-cache')) $('refresh-cache').onclick = () => sync(true, true);
$('more').onclick = () => { state.limit += PAGE_SIZE; render(true); };
$('reset').onclick = () => { state.query = ''; $('search').value = ''; if (state.category === 'all') render(); else document.querySelector('[data-category="all"]').click(); };
$('zoom').oninput = () => { const value=Number($('zoom').value); if(value>=48 && value<=1024)setZoom(); };
$('zoom').onchange = setZoom;
$('zoom').addEventListener('blur',setZoom);
$('zoom-in').onclick = () => zoomAt((Number($('zoom').value)||180)*1.2);
$('zoom-out').onclick = () => zoomAt((Number($('zoom').value)||180)/1.2);
$('close').onclick = () => $('preview').close();
$('preview').addEventListener('click', event => { const rect = $('preview').getBoundingClientRect(); if (event.target === $('preview') && (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom)) $('preview').close(); });
$('preview-image').onerror = () => {
  const img = $('preview-image');
  if (state.current && !img.dataset.fallback && img.src !== state.current.url) { img.dataset.fallback = '1'; img.src = state.current.url; return; }
  img.hidden = true; $('preview-image-error').hidden = false;
};
$('preview-image').onload = () => { $('preview-image').hidden = false; $('preview-image-error').hidden = true; };
$('copy').onclick = copyLink;
$('download').onclick = download;
$('previous').onclick = () => stepPreview(-1);
$('next').onclick = () => stepPreview(1);
$('reset-view').onclick = resetView;
$('copy-svg').onclick = copySvg;
$('copy-png').onclick = copyPngLink;
$('download-png').onclick = downloadPng;
$('preview-png').onerror = () => {
  const img = $('preview-png');
  if (state.current && !img.dataset.fallback && img.src !== state.current.pngUrl) { img.dataset.fallback = '1'; img.src = state.current.pngUrl; }
};
$('copy-config').onclick = () => { if (state.current) copyText(`icon: "${state.current.url}"`, qText('配置片段已复制，可直接粘贴使用。')); };
installCanvas();
document.addEventListener('keydown', event => {
  if (!$('preview').open || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || event.ctrlKey || event.metaKey || event.altKey) return;
  const actions = {ArrowLeft:()=>stepPreview(-1),ArrowRight:()=>stepPreview(1),'+':()=>zoomAt(Number($('zoom').value)*1.2),'=':()=>zoomAt(Number($('zoom').value)*1.2),'-':()=>zoomAt(Number($('zoom').value)/1.2),'0':resetView};
  if (actions[event.key]) { event.preventDefault(); actions[event.key](); }
});
document.addEventListener('keydown', event => { if (event.key === '/' && !$('preview').open && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) && !event.ctrlKey && !event.metaKey) { event.preventDefault(); $('search').focus(); } });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  const autoBust = isAutoRefreshDue();
  if (autoBust || Date.now() - state.synced >= INTERVAL) sync(false, autoBust);
});
setInterval(() => { if (!document.hidden) sync(false, isAutoRefreshDue()); }, INTERVAL);
const bootAutoRefresh = isAutoRefreshDue();
const bootBust = bootAutoRefresh ? Date.now() : readRefreshCache()?.bustAt;
document.querySelectorAll('[data-feature]').forEach(img => {
  const encoded = `icon/svg/${featureFolder(img.dataset.group)}/${encodeURIComponent(img.dataset.feature)}.svg`;
  img.src = bootBust ? `${RAW}${encoded}?t=${bootBust}` : `${CDN}${encoded}`;
});
sync(false, bootAutoRefresh);

// Exhibition motion stays optional and never blocks browsing or data loading.
if (typeof IntersectionObserver === 'function' && !reducedMotion()) {
  const observer = new IntersectionObserver(entries => entries.forEach(entry => {
    if (entry.isIntersecting) { entry.target.classList.add('in-view'); observer.unobserve(entry.target); }
  }), {threshold:.08});
  document.querySelectorAll('.hero-copy, .hero-art, .section-heading, .search-row, .filter-row, .closing').forEach((element,index) => {
    element.classList.add('reveal'); element.style.transitionDelay = `${index < 2 ? index * 120 : 0}ms`; observer.observe(element);
  });
}
document.querySelectorAll('.hero-art').forEach(art => {
  art.addEventListener('pointermove', event => {
    if (event.pointerType !== 'mouse' || reducedMotion()) return;
    const rect = art.getBoundingClientRect();
    art.style.setProperty('--tilt-x', `${(event.clientX - rect.left - rect.width / 2) / rect.width * 9}deg`);
    art.style.setProperty('--tilt-y', `${-(event.clientY - rect.top - rect.height / 2) / rect.height * 7}deg`);
  });
  art.addEventListener('pointerleave', () => { art.style.setProperty('--tilt-x','0deg'); art.style.setProperty('--tilt-y','0deg'); });
});
document.querySelectorAll('[data-feature]').forEach(img => {
  const tile = img.parentElement;
  tile.setAttribute('role','button'); tile.setAttribute('tabindex','0'); tile.setAttribute('aria-label',qText('预览 {0}', img.alt));
  const open = () => { const icon = findFeatureIcon(img); if (icon) showPreview(icon); else toast(qText('图标库正在连接，请稍后再试。')); };
  tile.onclick = open;
  tile.addEventListener('keydown',event=>{if(event.key === 'Enter' || event.key === ' '){event.preventDefault();open();}});
});

document.addEventListener('qure-language-changed', () => {
  if (state.icons.length) render();
  if (state.current) $('preview-category').textContent = categoryLabel(state.current.category);
  document.querySelectorAll('[data-feature]').forEach(img => { const tile=img.closest('[role=\"button\"]'); if(tile) tile.setAttribute('aria-label',qText('预览 {0}', img.alt)); });
});
