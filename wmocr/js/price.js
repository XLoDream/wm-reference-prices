// warframe.market 参考价快照（纯前端，无需代理）
// 快照来源：https://github.com/XLoDream/wm-reference-prices （定期更新 prices.json）
// 结构：{ fetchedAt, items: { [slug]: { minSell, listings, updatedAt, ... } } }

const SNAPSHOT_URLS = [
  'https://cdn.jsdelivr.net/gh/XLoDream/wm-reference-prices@main/prices.json',
  'https://raw.githubusercontent.com/XLoDream/wm-reference-prices/main/prices.json',
];
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;

export class WmPriceClient {
  constructor(options = {}) {
    this.snapshotUrl = options.snapshotUrl || '';
    this.snapshot = null;
    this.snapshotAt = 0;
    this._loading = null;
  }

  setSnapshotUrl(url) {
    this.snapshotUrl = (url || '').trim();
    this.snapshot = null;
    this.snapshotAt = 0;
  }

  async _fetchSnapshot(timeoutMs = 20000) {
    const urls = this.snapshotUrl ? [this.snapshotUrl, ...SNAPSHOT_URLS] : SNAPSHOT_URLS;
    let lastErr = null;
    for (const url of [...new Set(urls)]) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        const resp = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const data = await resp.json();
        if (!data || typeof data !== 'object' || !data.items) throw new Error('快照格式不正确');
        return data;
      } catch (e) {
        lastErr = e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error('价格快照加载失败：' + (lastErr && lastErr.message ? lastErr.message : lastErr));
  }

  async loadSnapshot(force = false) {
    const now = Date.now();
    if (!force && this.snapshot && now - this.snapshotAt < SNAPSHOT_TTL_MS) {
      return this.snapshot;
    }
    if (this._loading) return this._loading;
    this._loading = this._fetchSnapshot()
      .then((data) => {
        this.snapshot = data;
        this.snapshotAt = Date.now();
        return data;
      })
      .finally(() => {
        this._loading = null;
      });
    return this._loading;
  }

  // 批量查价：匹配物品名 → 从快照取参考价 → 逐项结果与汇总
  async priceCandidates(matcher, candidates, _workers = 8, force = false) {
    const snapshot = await this.loadSnapshot(force);
    const items = snapshot.items || {};
    const resolved = [];
    let matched = 0;
    let total = 0;
    let missingPrice = 0;
    let latestUpdated = 0;

    for (const c of candidates) {
      const name = String(c.name || '').trim();
      let qty = Number(c.quantity || 1);
      if (!Number.isFinite(qty) || qty < 1) qty = 1;
      qty = Math.floor(qty);
      const m = matcher.matchItem(name);
      const item = m.item;
      const entry = {
        name,
        quantity: qty,
        source: c.source || null,
        match: m.status,
        item,
        slug: null,
        lowest: null,
        listings: 0,
        subtotal: null,
        error: null,
      };
      if (item && item.slug) {
        entry.slug = item.slug;
        matched++;
        const rec = items[item.slug];
        if (rec && rec.minSell != null) {
          entry.lowest = Number(rec.minSell);
          entry.listings = Number(rec.listings || 0);
          entry.subtotal = Math.round(entry.lowest) * qty;
          total += entry.subtotal;
          if (rec.updatedAt && Number(rec.updatedAt) > latestUpdated) latestUpdated = Number(rec.updatedAt);
        } else {
          missingPrice++;
        }
      } else if (m.status === 'ambiguous') {
        entry.candidates = (m.candidates || []).slice(0, 4).map((x) => x.name_zh || x.name_en);
      }
      resolved.push(entry);
    }

    return {
      results: resolved,
      summary: {
        total: resolved.length,
        matched,
        unmatched: resolved.length - matched,
        missing_price: missingPrice,
        total_platinum: total,
      },
      fetchedAt: snapshot.fetchedAt || null,
      updatedAt: latestUpdated || snapshot.fetchedAt || null,
    };
  }
}
