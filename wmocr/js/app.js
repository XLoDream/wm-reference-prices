// wmocr 前端入口：图片上传/粘贴 → 浏览器内 PP-OCRv6 识别 → 匹配物品名 → WM 查价
import { PpOcrEngine } from './ocr.js';
import { ItemMatcher } from './matcher.js';
import { WmPriceClient } from './price.js';

const $ = (id) => document.getElementById(id);

const state = {
  items: [],
  activeId: null,
  seq: 0,
  engine: null,
  matcher: null,
  priceClient: new WmPriceClient(),
  processing: false,
  modelReady: false,
};

const els = {
  dropzone: $('dropzone'),
  fileInput: $('fileInput'),
  fileList: $('fileList'),
  fileCount: $('fileCount'),
  emptyTip: $('emptyTip'),
  content: $('content'),
  previewImg: $('previewImg'),
  ocrText: $('ocrText'),
  ocrMeta: $('ocrMeta'),
  priceBody: $('priceBody'),
  priceSub: $('priceSub'),
  statTime: $('statTime'),
  statLines: $('statLines'),
  statMatch: $('statMatch'),
  badgeModel: $('badgeModel'),
  badgeEngine: $('badgeEngine'),
  btnRefresh: $('btnRefresh'),
  btnCopyText: $('btnCopyText'),
  btnCopyPrice: $('btnCopyPrice'),
  btnClear: $('btnClear'),
  proxyInput: $('proxyInput'),
  proxySave: $('proxySave'),
  toast: $('toast'),
};

function toast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => els.toast.classList.remove('show'), 1800);
}

function setBadge(el, text, cls) {
  el.className = 'badge' + (cls ? ' ' + cls : '');
  el.innerHTML = '<span class="dot"></span>' + text;
}

// ---------- 初始化 ----------
async function init() {
  const saved = localStorage.getItem('wmocr_snapshot_url') || '';
  els.proxyInput.value = saved;
  state.priceClient.setSnapshotUrl(saved);

  if (!window.ort) {
    setBadge(els.badgeModel, 'onnxruntime-web 加载失败', 'err');
    return;
  }
  setBadge(els.badgeModel, '模型加载中…', '');
  setBadge(els.badgeEngine, '浏览器 WASM 推理', 'gray');
  // wasm 二进制与 ort.min.js 放在同一目录（vendor/ort）
  window.ort.env.wasm.wasmPaths = new URL('vendor/ort/', location.href).href;

  const engine = new PpOcrEngine(window.ort, {
    detUrl: 'models/PP-OCRv6_det_small.onnx',
    recUrl: 'models/PP-OCRv6_rec_small.onnx',
    dictUrl: 'data/dict.json',
    maxSideLen: 1600,
  });
  state.engine = engine;

  // 物品表与模型并行加载
  const matcherPromise = fetch('data/item.json')
    .then((r) => r.json())
    .then((j) => ItemMatcher.fromItemJson(j));
  try {
    const [_, matcher] = await Promise.all([
      engine.init((p, msg) => setBadge(els.badgeModel, msg || `模型加载中 ${Math.round(p * 100)}%`, '')),
      matcherPromise,
    ]);
    state.matcher = matcher;
    state.modelReady = true;
    setBadge(els.badgeModel, 'OCR 模型已就绪', 'ok');
  } catch (e) {
    console.error(e);
    setBadge(els.badgeModel, '模型加载失败：' + (e.message || e), 'err');
    toast('模型加载失败，请通过 wmocr.bat / serve.py 启动后访问');
  }
}

// ---------- 图片处理 ----------
function addFiles(fileList) {
  const files = [...fileList].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  let firstNewId = null;
  for (const f of files) {
    const item = {
      id: ++state.seq,
      file: f,
      name: f.name || `粘贴截图-${state.seq}.png`,
      url: URL.createObjectURL(f),
      status: 'pending',
      error: null,
      ocr: null,
      candidates: [],
      price: null,
      priceError: null,
      priceLoading: false,
    };
    state.items.push(item);
    if (firstNewId === null) firstNewId = item.id;
  }
  // 新增图片时自动切换到新图片
  if (firstNewId !== null) state.activeId = firstNewId;
  renderFileList();
  renderActive();
  processQueue();
}

async function processQueue() {
  if (state.processing) return;
  state.processing = true;
  try {
    while (true) {
      const item = state.items.find((x) => x.status === 'pending');
      if (!item) break;
      await processItem(item);
    }
  } finally {
    state.processing = false;
  }
}

async function processItem(item) {
  if (!state.modelReady) {
    // 等模型加载完成（最多 120s）
    const t0 = Date.now();
    while (!state.modelReady && Date.now() - t0 < 120000) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  if (!state.modelReady) {
    item.status = 'error';
    item.error = '模型尚未就绪';
    renderFileList();
    renderActive();
    return;
  }
  item.status = 'ocr';
  renderFileList();
  if (state.activeId === item.id) renderActive();
  try {
    const imageData = await fileToImageData(item.file, 2000);
    const result = await state.engine.recognize(imageData);
    item.ocr = result;
    item.candidates = state.matcher.scanTextItems(result.text || '');
    item.status = 'done';
    renderFileList();
    renderActive();
    await priceItem(item, false);
  } catch (e) {
    console.error(e);
    item.status = 'error';
    item.error = e.message || String(e);
    renderFileList();
    renderActive();
  }
}

async function priceItem(item, force) {
  if (!item.candidates.length) {
    item.price = null;
    item.priceLoading = false;
    renderActive();
    return;
  }
  item.priceLoading = true;
  item.priceError = null;
  renderActive();
  try {
    item.price = await state.priceClient.priceCandidates(state.matcher, item.candidates, 8, force);
  } catch (e) {
    item.priceError = e.message || String(e);
  } finally {
    item.priceLoading = false;
    renderActive();
  }
}

async function fileToImageData(file, maxSide) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch (e) {
    throw new Error('无法读取图片：' + (e.message || e));
  }
  let w = bitmap.width;
  let h = bitmap.height;
  const scale = Math.min(1, maxSide / Math.max(w, h));
  w = Math.max(1, Math.round(w * scale));
  h = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  if (bitmap.close) bitmap.close();
  return ctx.getImageData(0, 0, w, h);
}

// ---------- 渲染 ----------
function activeItem() {
  return state.items.find((x) => x.id === state.activeId) || null;
}

function renderFileList() {
  els.fileCount.textContent = state.items.length;
  els.fileList.innerHTML = '';
  for (const item of state.items) {
    const div = document.createElement('div');
    div.className = 'file-item' + (item.id === state.activeId ? ' active' : '');
    const statusText =
      item.status === 'pending' ? '等待识别' :
      item.status === 'ocr' ? '识别中…' :
      item.status === 'error' ? '失败：' + (item.error || '') :
      item.priceLoading ? '查价中…' : '完成';
    const statusCls = item.status === 'done' ? 'done' : item.status === 'error' ? 'error' : '';
    div.innerHTML = `
      <img src="${item.url}" alt="">
      <div class="file-info">
        <div class="file-name"></div>
        <div class="file-status ${statusCls}">
          ${item.status === 'ocr' || item.status === 'pending' || item.priceLoading ? '<span class="spinner"></span>' : ''}
          <span class="st-text"></span>
        </div>
      </div>
      <button class="file-remove" title="移除">×</button>`;
    div.querySelector('.file-name').textContent = item.name;
    div.querySelector('.st-text').textContent = statusText;
    div.addEventListener('click', (e) => {
      if (e.target.closest('.file-remove')) return;
      state.activeId = item.id;
      renderFileList();
      renderActive();
    });
    div.querySelector('.file-remove').addEventListener('click', () => removeItem(item.id));
    els.fileList.appendChild(div);
  }
}

function removeItem(id) {
  const idx = state.items.findIndex((x) => x.id === id);
  if (idx < 0) return;
  URL.revokeObjectURL(state.items[idx].url);
  state.items.splice(idx, 1);
  if (state.activeId === id) {
    state.activeId = state.items.length ? state.items[Math.max(0, idx - 1)].id : null;
  }
  renderFileList();
  renderActive();
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderActive() {
  const item = activeItem();
  const has = !!item;
  els.emptyTip.style.display = has ? 'none' : '';
  els.content.style.display = has ? 'flex' : 'none';
  els.btnRefresh.disabled = !has || !item.candidates.length;
  els.btnCopyText.disabled = !has || !item.ocr;
  els.btnCopyPrice.disabled = !has || !item.price;
  if (!has) {
    els.statTime.textContent = '—';
    els.statLines.textContent = '—';
    els.statMatch.textContent = '—';
    return;
  }
  els.previewImg.src = item.url;

  // 统计
  els.statTime.textContent = item.ocr ? item.ocr.elapsed.toFixed(2) + 's' : '—';
  els.statLines.textContent = item.ocr ? String(item.ocr.lines.length) : '—';
  const sm = item.price && item.price.summary;
  els.statMatch.textContent = sm ? `${sm.matched}/${sm.total}` : (item.candidates.length ? item.candidates.length + ' 项' : '0');

  // OCR 文本
  if (item.status === 'error') {
    els.ocrText.textContent = '识别失败：' + (item.error || '');
    els.ocrMeta.textContent = '';
  } else if (item.ocr) {
    els.ocrText.textContent = item.ocr.text || '（未识别到文字）';
    els.ocrMeta.textContent = `${item.ocr.lines.length} 行 · ${item.ocr.elapsed.toFixed(2)}s`;
  } else {
    els.ocrText.textContent = item.status === 'ocr' ? '识别中，请稍候…' : '等待识别…';
    els.ocrMeta.textContent = '';
  }

  renderPricePanel(item);
}

function renderPricePanel(item) {
  const body = els.priceBody;
  if (!item.candidates.length) {
    els.priceSub.textContent = '';
    body.innerHTML = `<div class="price-note">未在识别文本中发现可在 warframe.market 查到的物品。<br>（资源、星币/白金、Forma 蓝图、已揭开紫卡等不在 WM 可交易物品列表内）</div>`;
    return;
  }
  if (item.priceLoading) {
    els.priceSub.textContent = '';
    body.innerHTML = `<div class="price-loading"><span class="spinner"></span>正在加载价格快照并查询（${item.candidates.length} 项）…</div>`;
    return;
  }
  if (item.priceError) {
    els.priceSub.textContent = '';
    body.innerHTML = `<div class="price-error">查价失败：${esc(item.priceError)}<br>
      价格快照来自 GitHub（XLoDream/wm-reference-prices），请检查网络连接，或在左侧填写可访问的快照地址。</div>`;
    return;
  }
  const data = item.price;
  if (!data) {
    body.innerHTML = '';
    return;
  }
  const { results, summary } = data;
  const snapTs = data.updatedAt || data.fetchedAt;
  const snapTxt = snapTs ? ` · 快照更新于 ${fmtTime(snapTs)}` : '';
  els.priceSub.textContent = `匹配 ${summary.matched}/${summary.total} 项 · 参考总价约 ${summary.total_platinum}p（参考最低价 × 数量）${snapTxt}`;

  const priced = results.filter((r) => r.slug);
  const unpriced = results.filter((r) => !r.slug);
  const noPrice = priced.filter((r) => r.lowest == null);

  let html = '';
  if (priced.length) {
    html += `<table class="price-table">
      <thead><tr>
        <th>物品</th><th class="num">参考最低</th><th class="num">在售挂单</th><th class="num">数量</th><th class="num">小计</th>
      </tr></thead><tbody>`;
    for (const r of priced) {
      const zh = (r.item && (r.item.name_zh || r.item.name_en)) || r.name;
      let tag = '';
      if (r.match === 'prefix') tag = '<span class="price-tag">截断匹配</span>';
      else if (r.match === 'fuzzy') tag = '<span class="price-tag">模糊匹配</span>';
      html += `<tr>
        <td>${esc(zh)}${tag}</td>
        <td class="num">${r.lowest != null ? r.lowest + 'p' : '—'}</td>
        <td class="num">${r.listings || 0}</td>
        <td class="num">${r.quantity}</td>
        <td class="num sub">${r.subtotal != null ? r.subtotal + 'p' : '—'}</td>
      </tr>`;
    }
    html += '</tbody></table>';
  }

  if (noPrice.length) {
    html += `<div class="price-note">快照中暂无报价：${noPrice.map((r) => esc(r.name)).join('、')}</div>`;
  }
  if (unpriced.length) {
    const parts = unpriced.map((r) => {
      const base = esc(r.name);
      if (r.match === 'ambiguous' && r.candidates && r.candidates.length) {
        return `${base}（名称不完整，可能为：${r.candidates.map(esc).join(' / ')}）`;
      }
      return base;
    });
    html += `<div class="price-note"><b>未匹配：</b>${parts.join('、')}</div>`;
  }
  body.innerHTML = html;
}

function fmtTime(ts) {
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function priceToText(data) {
  const { results, summary } = data;
  const lines = [];
  lines.push(`【WM 参考价】匹配 ${summary.matched}/${summary.total} 项 · 参考总价约 ${summary.total_platinum}p（参考最低价 × 数量）`);
  for (const r of results) {
    if (!r.slug) continue;
    const zh = (r.item && (r.item.name_zh || r.item.name_en)) || r.name;
    const tag = r.match === 'prefix' ? '（截断匹配）' : r.match === 'fuzzy' ? '（模糊匹配）' : '';
    lines.push(`${zh}${tag}  ${r.lowest != null ? r.lowest + 'p' : '—'}  挂单${r.listings || 0}  ×${r.quantity}  小计${r.subtotal != null ? r.subtotal + 'p' : '—'}`);
  }
  const un = results.filter((r) => !r.slug).map((r) => r.name);
  if (un.length) lines.push('未匹配：' + un.join('、'));
  return lines.join('\n');
}

// ---------- 事件 ----------
els.dropzone.addEventListener('click', () => els.fileInput.click());
els.dropzone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') els.fileInput.click();
});
els.fileInput.addEventListener('change', (e) => {
  addFiles(e.target.files);
  e.target.value = '';
});
['dragenter', 'dragover'].forEach((ev) =>
  els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    els.dropzone.classList.add('dragover');
  })
);
['dragleave', 'drop'].forEach((ev) =>
  els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('dragover');
  })
);
els.dropzone.addEventListener('drop', (e) => {
  if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
});
window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  const files = [];
  for (const it of items) {
    if (it.type && it.type.startsWith('image/')) {
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});

els.btnRefresh.addEventListener('click', async () => {
  const item = activeItem();
  if (!item || !item.candidates.length) return;
  els.btnRefresh.disabled = true;
  await priceItem(item, true);
  renderActive();
  toast('已刷新价格');
});
els.btnCopyText.addEventListener('click', async () => {
  const item = activeItem();
  if (!item || !item.ocr) return;
  try {
    await navigator.clipboard.writeText(item.ocr.text || '');
    toast('已复制 OCR 文本');
  } catch (e) {
    toast('复制失败：' + (e.message || e));
  }
});
els.btnCopyPrice.addEventListener('click', async () => {
  const item = activeItem();
  if (!item || !item.price) return;
  try {
    await navigator.clipboard.writeText(priceToText(item.price));
    toast('已复制价格结果');
  } catch (e) {
    toast('复制失败：' + (e.message || e));
  }
});
els.btnClear.addEventListener('click', () => {
  for (const item of state.items) URL.revokeObjectURL(item.url);
  state.items = [];
  state.activeId = null;
  renderFileList();
  renderActive();
});
els.proxySave.addEventListener('click', () => {
  const val = els.proxyInput.value.trim();
  localStorage.setItem('wmocr_snapshot_url', val);
  state.priceClient.setSnapshotUrl(val);
  toast(val ? '已保存快照地址' : '已恢复默认快照地址');
});

init();
