// PP-OCRv6 纯前端 OCR 管线：DBNet 文本检测 + CRNN/CTC 文本识别
// 依赖 onnxruntime-web（WASM），无需任何后端

const DET_LIMIT_MIN_SIDE = 736;
const DET_LIMIT_MAX_SIDE = 2000;
const REC_HEIGHT = 48;

// 双线性缩放 RGBA → RGB
function resizeRGB(rgba, sw, sh, dw, dh) {
  const out = new Uint8ClampedArray(dw * dh * 3);
  const xRatio = sw / dw;
  const yRatio = sh / dh;
  const x0s = new Int32Array(dw);
  const x1s = new Int32Array(dw);
  const wxs = new Float32Array(dw);
  for (let x = 0; x < dw; x++) {
    let fx = (x + 0.5) * xRatio - 0.5;
    if (fx < 0) fx = 0;
    if (fx > sw - 1) fx = sw - 1;
    const x0 = Math.floor(fx);
    x0s[x] = x0;
    x1s[x] = Math.min(sw - 1, x0 + 1);
    wxs[x] = fx - x0;
  }
  for (let y = 0; y < dh; y++) {
    let fy = (y + 0.5) * yRatio - 0.5;
    if (fy < 0) fy = 0;
    if (fy > sh - 1) fy = sh - 1;
    const y0 = Math.floor(fy);
    const y1 = Math.min(sh - 1, y0 + 1);
    const wy = fy - y0;
    const row0 = y0 * sw;
    const row1 = y1 * sw;
    for (let x = 0; x < dw; x++) {
      const x0 = x0s[x];
      const x1 = x1s[x];
      const wx = wxs[x];
      const i00 = (row0 + x0) * 4;
      const i10 = (row0 + x1) * 4;
      const i01 = (row1 + x0) * 4;
      const i11 = (row1 + x1) * 4;
      const o = (y * dw + x) * 3;
      for (let c = 0; c < 3; c++) {
        const top = rgba[i00 + c] * (1 - wx) + rgba[i10 + c] * wx;
        const bot = rgba[i01 + c] * (1 - wx) + rgba[i11 + c] * wx;
        out[o + c] = top * (1 - wy) + bot * wy;
      }
    }
  }
  return out;
}

// RGB 字节 → 归一化 NCHW float32（mean 0.5 / std 0.5）
function rgbToTensor(rgb, w, h) {
  const plane = w * h;
  const t = new Float32Array(3 * plane);
  for (let i = 0, p = 0; i < plane; i++, p += 3) {
    t[i] = rgb[p] / 127.5 - 1;
    t[plane + i] = rgb[p + 1] / 127.5 - 1;
    t[2 * plane + i] = rgb[p + 2] / 127.5 - 1;
  }
  return t;
}

export class PpOcrEngine {
  constructor(ortLib, options = {}) {
    this.ort = ortLib;
    this.detUrl = options.detUrl || '../models/PP-OCRv6_det_small.onnx';
    this.recUrl = options.recUrl || '../models/PP-OCRv6_rec_small.onnx';
    this.dictUrl = options.dictUrl || '../data/dict.json';
    this.maxSideLen = options.maxSideLen || 1600;
    this.thresh = 0.3;
    this.boxThresh = 0.5;
    this.unclipRatio = 1.6;
    this.detSession = null;
    this.recSession = null;
    this.dict = null;
    this._inited = false;
  }

  async init(onProgress) {
    if (this._inited) return;
    const ort = this.ort;
    if (ort.env && ort.env.wasm) {
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
    }
    const report = (p, msg) => onProgress && onProgress(p, msg);
    report(0.05, '加载字典…');
    const dictResp = await fetch(this.dictUrl);
    if (!dictResp.ok) throw new Error(`字典加载失败: ${dictResp.status}`);
    this.dict = await dictResp.json();
    report(0.15, '加载检测模型…');
    this.detSession = await ort.InferenceSession.create(this.detUrl, {
      executionProviders: ['wasm'],
    });
    report(0.5, '加载识别模型…');
    this.recSession = await ort.InferenceSession.create(this.recUrl, {
      executionProviders: ['wasm'],
    });
    report(1, '模型已就绪');
    this._inited = true;
  }

  // 检测文本区域，返回原图坐标框 [{x0,y0,x1,y1,score}]
  async detect(rgba, w, h) {
    const ort = this.ort;
    let scale = Math.min(1, this.maxSideLen / Math.max(w, h));
    if (Math.min(w, h) * scale < DET_LIMIT_MIN_SIDE) {
      scale = Math.min(DET_LIMIT_MIN_SIDE / Math.min(w, h), DET_LIMIT_MAX_SIDE / Math.max(w, h));
    }
    const dw = Math.max(32, Math.round((w * scale) / 32) * 32);
    const dh = Math.max(32, Math.round((h * scale) / 32) * 32);
    const rgb = resizeRGB(rgba, w, h, dw, dh);
    const tensor = rgbToTensor(rgb, dw, dh);
    const feeds = {};
    feeds[this.detSession.inputNames[0]] = new ort.Tensor('float32', tensor, [1, 3, dh, dw]);
    const out = await this.detSession.run(feeds);
    const map = out[this.detSession.outputNames[0]];
    const [, , oh, ow] = map.dims;
    const prob = map.data;

    // 二值化 + 连通域（8 邻域）
    const mask = new Uint8Array(ow * oh);
    for (let i = 0; i < mask.length; i++) mask[i] = prob[i] > this.thresh ? 1 : 0;
    const visited = new Uint8Array(ow * oh);
    const stack = new Int32Array(ow * oh);
    const comps = [];
    for (let idx = 0; idx < mask.length; idx++) {
      if (!mask[idx] || visited[idx]) continue;
      let sp = 0;
      stack[sp++] = idx;
      visited[idx] = 1;
      let minX = ow, maxX = -1, minY = oh, maxY = -1, count = 0;
      while (sp > 0) {
        const p = stack[--sp];
        const px = p % ow;
        const py = (p - px) / ow;
        count++;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < 0 || ny >= oh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nx = px + dx;
            if (nx < 0 || nx >= ow) continue;
            const np = ny * ow + nx;
            if (mask[np] && !visited[np]) {
              visited[np] = 1;
              stack[sp++] = np;
            }
          }
        }
      }
      comps.push({ minX, maxX, minY, maxY, count });
    }

    const sx = w / dw;
    const sy = h / dh;
    const boxes = [];
    for (const c of comps) {
      const bw = c.maxX - c.minX + 1;
      const bh = c.maxY - c.minY + 1;
      if (bw < 3 || bh < 3 || c.count < 4) continue;
      // 框内平均置信度
      let sum = 0;
      let n = 0;
      for (let y = c.minY; y <= c.maxY; y++) {
        const row = y * ow;
        for (let x = c.minX; x <= c.maxX; x++) {
          sum += prob[row + x];
          n++;
        }
      }
      const score = sum / n;
      if (score < this.boxThresh) continue;
      // 映射回原图并 unclip 扩张（DB 输出为收缩后的文字区域）
      let x0 = c.minX * sx;
      let y0 = c.minY * sy;
      let x1 = (c.maxX + 1) * sx;
      let y1 = (c.maxY + 1) * sy;
      const bw0 = x1 - x0;
      const bh0 = y1 - y0;
      const off = (this.unclipRatio * (bw0 * bh0)) / (2 * (bw0 + bh0) + 1e-6) + 2;
      x0 = Math.max(0, Math.floor(x0 - off));
      y0 = Math.max(0, Math.floor(y0 - off));
      x1 = Math.min(w, Math.ceil(x1 + off));
      y1 = Math.min(h, Math.ceil(y1 + off));
      if (x1 - x0 < 4 || y1 - y0 < 4) continue;
      boxes.push({ x0, y0, x1, y1, score });
    }
    return boxes;
  }

  // 识别单个文本行
  async recognizeBox(rgba, w, h, box) {
    const ort = this.ort;
    const cw = box.x1 - box.x0;
    const ch = box.y1 - box.y0;
    const crop = new Uint8ClampedArray(cw * ch * 4);
    for (let y = 0; y < ch; y++) {
      const src = ((box.y0 + y) * w + box.x0) * 4;
      crop.set(rgba.subarray(src, src + cw * 4), y * cw * 4);
    }
    const rh = REC_HEIGHT;
    const rw = Math.max(8, Math.round((rh * cw) / ch));
    const rgb = resizeRGB(crop, cw, ch, rw, rh);
    const tensor = rgbToTensor(rgb, rw, rh);
    const feeds = {};
    feeds[this.recSession.inputNames[0]] = new ort.Tensor('float32', tensor, [1, 3, rh, rw]);
    const out = await this.recSession.run(feeds);
    const res = out[this.recSession.outputNames[0]];
    const [, T, C] = res.dims;
    const data = res.data;
    const dict = this.dict;
    let text = '';
    const confs = [];
    let prev = -1;
    for (let t = 0; t < T; t++) {
      const base = t * C;
      let best = 0;
      let bestV = data[base];
      for (let c = 1; c < C; c++) {
        const v = data[base + c];
        if (v > bestV) {
          bestV = v;
          best = c;
        }
      }
      if (best !== 0 && best !== prev) {
        const chStr = dict[best] || '';
        if (chStr) {
          text += chStr;
          // 模型输出已经过 softmax，最大值即该字符置信度
          confs.push(bestV);
        }
      }
      prev = best;
    }
    const score = confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : 0;
    return { text: text.trim(), score };
  }

  // 整图识别：返回 { items:[{text,score,box}], lines:[...], text, elapsed }
  async recognize(imageData) {
    const t0 = performance.now();
    const { width: w, height: h, data: rgba } = imageData;
    const boxes = await this.detect(rgba, w, h);
    const items = [];
    for (const b of boxes) {
      const { text, score } = await this.recognizeBox(rgba, w, h, b);
      if (text) items.push({ text, score, box: [b.x0, b.y0, b.x1, b.y1] });
    }
    // 按纵向重叠聚合成行，行内按 x 排序
    const groups = [];
    for (const it of items.sort((a, b) => (a.box[1] + a.box[3]) / 2 - (b.box[1] + b.box[3]) / 2)) {
      const yc = (it.box[1] + it.box[3]) / 2;
      const ih = it.box[3] - it.box[1];
      let g = null;
      for (const grp of groups) {
        const overlap = Math.min(grp.y1, it.box[3]) - Math.max(grp.y0, it.box[1]);
        const minH = Math.min(grp.y1 - grp.y0, ih);
        if (overlap > minH * 0.45) {
          g = grp;
          break;
        }
      }
      if (!g) {
        g = { y0: it.box[1], y1: it.box[3], yc, items: [] };
        groups.push(g);
      }
      g.items.push(it);
      g.y0 = Math.min(g.y0, it.box[1]);
      g.y1 = Math.max(g.y1, it.box[3]);
      g.yc = (g.y0 + g.y1) / 2;
    }
    groups.sort((a, b) => a.y0 - b.y0);
    const lines = [];
    for (const g of groups) {
      g.items.sort((a, b) => a.box[0] - b.box[0]);
      lines.push({
        text: g.items.map((x) => x.text).join(' '),
        y0: g.y0,
        y1: g.y1,
        items: g.items,
      });
    }
    const text = lines.map((l) => l.text).join('\n');
    return { items, lines, text, elapsed: (performance.now() - t0) / 1000 };
  }
}
