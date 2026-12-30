// WM 物品名匹配：精确 → 唯一前缀（UI 截断）→ 模糊（OCR 错字），并从 OCR 文本中扫描物品
// 逻辑与 Python 版 wm_price.py 保持一致，纯前端实现

const FUZZY_MIN_LEN = 5;
const FUZZY_FULL_THRESHOLD = 0.86;
const FUZZY_PREFIX_THRESHOLD = 0.86;
const FUZZY_SCAN_THRESHOLD = 0.86;
const FUZZY_MARGIN = 0.04;

// 游戏仓库/商店卡片上的状态标签，匹配前先剔除
const NOISE_WORDS_RE = /(已拥有|已制造|已掌握|已装备|已收藏|已入库|未制造|制造中|可制造|装备中)/g;

export function normText(text) {
  return String(text || '').toLowerCase().replace(/[^0-9a-z\u4e00-\u9fff]+/g, '');
}

export function cleanName(name) {
  let s = String(name || '').replace(NOISE_WORDS_RE, ' ');
  s = s.replace(/[✓√×]\s*\d{1,3}/g, ' ');
  // 去掉不紧邻字母数字的孤立数字（保留 H3、Mk1 这类名称内的数字）
  s = s.replace(/(?<![A-Za-z0-9])\d{1,3}\s*(?![A-Za-z0-9])/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

// 归一化编辑距离相似度：1 - dist / maxLen
function similarity(a, b) {
  const la = a.length;
  const lb = b.length;
  const maxLen = Math.max(la, lb);
  if (maxLen === 0) return 1;
  if (Math.abs(la - lb) / maxLen > 0.45) return 0;
  let prev = new Array(lb + 1);
  let cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      cur[j] = v;
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[lb] / maxLen;
}

function hasChinese(s) {
  return /[\u4e00-\u9fff]/.test(s);
}

export class ItemMatcher {
  constructor(items) {
    this.exact = new Map();
    this.byFirst = new Map();
    for (const it of items || []) {
      const info = {
        slug: it.slug,
        name_zh: it.name_zh,
        name_en: it.name_en,
        tags: it.tags || [],
        icon: it.icon || null,
        thumb: it.thumb || null,
      };
      for (const rawName of [it.name_zh, it.name_en]) {
        const nk = normText(rawName);
        if (!nk) continue;
        if (!this.exact.has(nk)) this.exact.set(nk, info);
        const first = nk[0];
        if (!this.byFirst.has(first)) this.byFirst.set(first, []);
        this.byFirst.get(first).push([nk, info]);
      }
    }
    // 每个首字符下按名称长度降序，扫描时最长优先
    for (const list of this.byFirst.values()) {
      list.sort((a, b) => b[0].length - a[0].length);
    }
  }

  static fromItemJson(json) {
    return new ItemMatcher(json && json.items ? json.items : []);
  }

  _fuzzyMatch(nk) {
    if (nk.length < FUZZY_MIN_LEN) return null;
    let pool = this.byFirst.get(nk[0]) || [];
    if (!pool.length) {
      if (nk.length > 48) return null;
      pool = [];
      for (const list of this.byFirst.values()) pool = pool.concat(list);
    }
    const n = nk.length;
    const scores = new Map();
    for (const [other, info] of pool) {
      const lo = other.length;
      if (lo < FUZZY_MIN_LEN) continue;
      let best = 0;
      // 1) 全长模糊（长度接近）
      if (Math.abs(lo - n) <= Math.max(1, Math.floor(n * 0.15))) {
        const r = similarity(nk, other);
        if (r >= FUZZY_FULL_THRESHOLD && r > best) best = r;
      }
      // 2) 截断名模糊：与候选等长前缀比较，乘 0.97 降权
      if (n < lo) {
        const r = similarity(nk, other.slice(0, n)) * 0.97;
        if (r >= FUZZY_PREFIX_THRESHOLD && r > best) best = r;
      }
      if (best <= 0) continue;
      const key = info.slug || other;
      const old = scores.get(key);
      if (!old || best > old[0]) scores.set(key, [best, info]);
    }
    if (!scores.size) return null;
    const ranked = [...scores.values()].sort((a, b) => b[0] - a[0]);
    const bestR = ranked[0][0];
    const secondR = ranked.length > 1 ? ranked[1][0] : 0;
    if (bestR - secondR >= FUZZY_MARGIN) {
      return { status: 'fuzzy', item: ranked[0][1], candidates: [] };
    }
    return {
      status: 'ambiguous',
      item: null,
      candidates: ranked.slice(0, 4).map((x) => x[1]),
    };
  }

  matchItem(name) {
    const nk = normText(cleanName(name));
    if (!nk) return { status: 'none', item: null, candidates: [] };
    const hit = this.exact.get(nk);
    if (hit) return { status: 'exact', item: hit, candidates: [] };
    if (nk.length >= 4) {
      const cands = [];
      const seen = new Set();
      for (const [other, info] of this.byFirst.get(nk[0]) || []) {
        if (other.startsWith(nk) && !seen.has(info.slug)) {
          seen.add(info.slug);
          cands.push(info);
        }
      }
      if (cands.length === 1) return { status: 'prefix', item: cands[0], candidates: [] };
      if (cands.length > 1) {
        const fz = this._fuzzyMatch(nk);
        if (fz && fz.status === 'fuzzy') return fz;
        return { status: 'ambiguous', item: null, candidates: cands };
      }
    }
    const fz = this._fuzzyMatch(nk);
    if (fz) return fz;
    return { status: 'none', item: null, candidates: [] };
  }

  _fuzzyWindowMatch(line, i) {
    const cands = this.byFirst.get(line[i]);
    if (!cands) return null;
    const rem = line.length - i;
    if (rem < FUZZY_MIN_LEN) return null;
    const second = line[i + 1];
    let best = null;
    for (const [nk, info] of cands) {
      const length = nk.length;
      if (length < FUZZY_MIN_LEN || length > rem) continue;
      // 前两个字符一致才进入相似度计算，大幅减少候选数量并降低误判
      if (nk[1] !== second) continue;
      const r = similarity(line.slice(i, i + length), nk);
      const threshold = length <= 7 ? 0.84 : FUZZY_SCAN_THRESHOLD;
      if (r >= threshold && (!best || r > best[0])) best = [r, length, info];
    }
    return best ? [best[1], best[2]] : null;
  }

  // 整段文本去掉换行后连续扫描：OCR 版面可能把同一物品名拆到两行或把多张卡片拼到一行
  scanTextItems(text) {
    const line = normText(cleanName(text));
    const found = [];
    const seen = new Set();
    const add = (info) => {
      const slug = info.slug;
      if (slug && !seen.has(slug)) {
        seen.add(slug);
        found.push({
          name: info.name_zh || info.name_en || slug,
          slug,
          quantity: 1,
          source: 'text',
        });
      }
    };
    if (!line) return found;
    const single = this.exact.get(line);
    if (single) {
      add(single);
      return found;
    }
    let i = 0;
    const n = line.length;
    while (i < n) {
      let matched = null;
      for (const [nk, info] of this.byFirst.get(line[i]) || []) {
        // 子串扫描要求名称足够长，避免把常见短词误判成物品
        const minLen = hasChinese(nk) ? 3 : 4;
        if (nk.length >= minLen && line.startsWith(nk, i)) {
          matched = [nk.length, info];
          break;
        }
      }
      if (!matched) matched = this._fuzzyWindowMatch(line, i);
      if (matched) {
        add(matched[1]);
        i += matched[0];
      } else {
        i += 1;
      }
    }
    return found;
  }
}
