#!/usr/bin/env node
// 抓取 Warframe Market 全物品列表与全物品参考价格
// 速率限制：最多 2 次请求/秒（串行 + 最小间隔 520ms）
// 输出格式与 XuanLuoWFTools 的本地缓存保持一致：
//   items.json  -> { fetchedAt, items: [compactItem, ...] }
//   prices.json -> { fetchedAt, items: { [slug]: { minSell, listings, [maxRank, rankPrices], updatedAt } } }

const fs = require('fs');
const path = require('path');

const API_BASE = 'https://api.warframe.market/v2';
const ASSET_BASE = 'https://warframe.market/static/assets/';
const LANGUAGE = 'zh-hans';
const PLATFORM = 'pc';
const USER_AGENT = 'VoidBazaar/1.0.0';

// Warframe Market 官方限制 3 次/秒；默认按 2.9 次/秒限速（约 345ms 间隔），
// 遇到 429 会自动增大间隔并退避重试
const API_MAX_RATE = 3;
const DEFAULT_RATE = 2.9;
const DEFAULT_WORKERS = 2;

const ROOT_DIR = __dirname;
const ITEMS_FILE = 'items.json';
const PRICES_FILE = 'prices.json';
const ARCHIVE_DIR = 'archive';
// 这些 tag 的物品只保留在 items.json 中，不抓取、不保存价格
const SKIP_PRICE_TAGS = new Set(['skin', 'relic']);

let minInterval = Math.ceil(1000 / DEFAULT_RATE);
let nextRequestAt = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 全局请求槽：无论多少个并发 worker，所有请求都按 minInterval 串行占位，整体不超限速
async function acquireSlot() {
  const now = Date.now();
  const slotAt = Math.max(now, nextRequestAt);
  nextRequestAt = slotAt + minInterval;
  const wait = slotAt - now;
  if (wait > 0) await delay(wait);
}

function parseArgs(argv) {
  const args = {
    resume: false,
    maxAgeHours: 12,
    limit: 0,
    outputDir: ROOT_DIR,
    rate: DEFAULT_RATE,
    workers: DEFAULT_WORKERS,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--resume') args.resume = true;
    else if (arg === '--max-age-hours') args.maxAgeHours = Number(argv[++i]) || 0;
    else if (arg === '--limit') args.limit = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === '--output') args.outputDir = path.resolve(argv[++i] || ROOT_DIR);
    else if (arg === '--rate') {
      args.rate = Math.min(API_MAX_RATE, Math.max(0.5, Number(argv[++i]) || DEFAULT_RATE));
    } else if (arg === '--workers') {
      args.workers = Math.max(1, Math.min(4, Math.floor(Number(argv[++i]) || DEFAULT_WORKERS)));
    } else if (arg === '--help' || arg === '-h') {
      console.log(`用法：node fetch-prices.js [选项]

选项：
  --resume               复用最近抓取过的价格，仅补齐缺失/过期条目
  --max-age-hours <小时> 配合 --resume 使用，默认 12 小时
  --limit <数量>         仅抓取前 N 个物品的价格（用于测试）
  --output <目录>        输出目录，默认当前脚本所在目录
  --rate <次/秒>         全局请求速率，默认 ${DEFAULT_RATE}，上限 ${API_MAX_RATE}（Warframe Market 官方限制）
  --workers <数量>       并发 worker 数，默认 ${DEFAULT_WORKERS}（仍受全局速率限制）`);
      process.exit(0);
    }
  }
  return args;
}

async function request(pathname, retries = 4) {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    await acquireSlot();

    try {
      const response = await fetch(API_BASE + pathname, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': USER_AGENT,
          Origin: 'https://warframe.market',
          Referer: 'https://warframe.market/',
          'Sec-Fetch-Dest': 'empty',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Site': 'same-site',
          Language: LANGUAGE,
          Platform: PLATFORM,
          Crossplay: 'true',
        },
        signal: AbortSignal.timeout(30000),
      });

      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 5000;
        // 429 时自动放慢全局速率，避免持续撞限流
        minInterval = Math.min(1200, minInterval + 80);
        nextRequestAt = Math.max(nextRequestAt, Date.now() + waitMs);
        console.error(`  [限流] 降低速率为约 ${(1000 / minInterval).toFixed(2)} 次/秒，等待 ${waitMs}ms`);
        throw new Error('HTTP 429 限流');
      }

      const text = await response.text();
      let payload;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        throw new Error(`返回内容不是 JSON（HTTP ${response.status}）`);
      }
      if (!response.ok || payload?.error) {
        const detail = payload?.error ? JSON.stringify(payload.error) : `HTTP ${response.status}`;
        throw new Error(`请求失败：${detail}`);
      }
      return payload?.data;
    } catch (err) {
      attempt += 1;
      if (attempt > retries) throw err;
      const backoff = Math.min(15000, 1000 * 2 ** attempt);
      console.error(`  [重试 ${attempt}/${retries}] ${pathname} -> ${err.message}，${backoff}ms 后重试`);
      await delay(backoff);
    }
  }
}

function assetUrl(value) {
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  return ASSET_BASE + String(value).replace(/^\/+/, '');
}

function compactItem(item) {
  const i18n = item?.i18n || {};
  const zh = i18n['zh-hans'] || i18n.en || {};
  const en = i18n.en || {};
  const name = zh.name || en.name || item?.slug || '';
  return {
    id: item?.id || '',
    slug: item?.slug || '',
    name,
    nameEn: en.name || '',
    icon: assetUrl(zh.icon || en.icon || ''),
    thumb: assetUrl(zh.thumb || en.thumb || zh.icon || en.icon || ''),
    tags: Array.isArray(item?.tags) ? item.tags : [],
    rarity: item?.rarity || '',
    maxRank: item?.maxRank ?? null,
    maxCharges: item?.maxCharges ?? null,
    maxAmberStars: item?.maxAmberStars ?? null,
    maxCyanStars: item?.maxCyanStars ?? null,
    bulkTradable: Boolean(item?.bulkTradable),
    subtypes: Array.isArray(item?.subtypes) ? item.subtypes : [],
    setRoot: Boolean(item?.setRoot),
    tradable: item?.tradable !== false,
  };
}

async function fetchItems() {
  const data = await request('/items');
  return (Array.isArray(data) ? data : [])
    .map(compactItem)
    .filter((item) => item.id && item.slug && item.tradable);
}

function summarizeSellList(list) {
  const sell = (Array.isArray(list) ? list : [])
    .filter((o) => o?.type === 'sell' && o.visible !== false && Number(o.platinum) > 0);
  const online = sell.filter((o) => o.user?.status !== 'offline');
  const pool = online.length ? online : sell;
  const prices = pool.map((o) => Number(o.platinum)).filter((n) => Number.isFinite(n) && n > 0);
  return { minSell: prices.length ? Math.min(...prices) : 0, listings: pool.length };
}

function summarizeRankedOrders(orders, maxRank) {
  const sell = (Array.isArray(orders) ? orders : [])
    .filter((o) => o?.type === 'sell' && o.visible !== false && Number(o.platinum) > 0);
  const summarizeRank = (rank) => {
    const list = sell.filter((o) => (Number(o.rank) || 0) === rank);
    const online = list.filter((o) => o.user?.status !== 'offline');
    const pool = online.length ? online : list;
    const prices = pool.map((o) => Number(o.platinum)).filter((n) => Number.isFinite(n) && n > 0);
    return { minSell: prices.length ? Math.min(...prices) : 0, listings: pool.length };
  };
  const zero = summarizeRank(0);
  const max = summarizeRank(maxRank);
  const values = [zero.minSell, max.minSell].filter((n) => n > 0);
  return {
    minSell: values.length ? Math.min(...values) : 0,
    listings: zero.listings + max.listings,
    maxRank,
    rankPrices: { '0': zero, [String(maxRank)]: max },
  };
}

async function fetchPriceForItem(item) {
  const slug = item.slug;
  const maxRank = Math.max(0, Number(item.maxRank) || 0);
  if (maxRank > 0) {
    const orders = await request(`/orders/item/${encodeURIComponent(slug)}`);
    return { ...summarizeRankedOrders(orders, maxRank), updatedAt: Date.now() };
  }
  const top = await request(`/orders/item/${encodeURIComponent(slug)}/top`);
  const sell = Array.isArray(top) ? top : top?.sell;
  return { ...summarizeSellList(sell), updatedAt: Date.now() };
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJson(filePath, data, pretty = false) {
  const tmpPath = `${filePath}.tmp`;
  const text = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  fs.writeFileSync(tmpPath, `${text}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function formatStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

// 完整抓取前先把上一轮的 prices.json 另存到 archive，避免被本轮结果覆盖
function archivePreviousPrices(pricesPath) {
  const existing = readJson(pricesPath);
  if (!existing || !existing.items || typeof existing.items !== 'object') return;
  const archiveDir = path.join(path.dirname(pricesPath), ARCHIVE_DIR);
  fs.mkdirSync(archiveDir, { recursive: true });
  const stamp = formatStamp(Number(existing.fetchedAt) || fs.statSync(pricesPath).mtimeMs);
  let target = path.join(archiveDir, `prices-${stamp}.json`);
  for (let i = 1; fs.existsSync(target); i += 1) {
    target = path.join(archiveDir, `prices-${stamp}-${i}.json`);
  }
  fs.copyFileSync(pricesPath, target);
  console.log(`  已归档上一轮价格到 ${target}`);
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  const min = Math.floor(sec / 60);
  const rest = sec % 60;
  return min > 0 ? `${min}分${String(rest).padStart(2, '0')}秒` : `${rest}秒`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  minInterval = Math.ceil(1000 / args.rate);
  const outputDir = args.outputDir;
  fs.mkdirSync(outputDir, { recursive: true });
  const itemsPath = path.join(outputDir, ITEMS_FILE);
  const pricesPath = path.join(outputDir, PRICES_FILE);

  console.log(`[1/2] 获取 Warframe Market 全物品列表...`);
  const items = await fetchItems();
  writeJson(itemsPath, { fetchedAt: Date.now(), items }, true);
  const rankedCount = items.filter((item) => Number(item.maxRank) > 0).length;
  console.log(`  已保存 ${items.length} 个可交易物品（其中 ${rankedCount} 个有等级，需查询完整订单）到 ${itemsPath}`);

  const isSkippedPrice = (item) => (item.tags || []).some((tag) => SKIP_PRICE_TAGS.has(tag));
  const priceItems = items.filter((item) => !isSkippedPrice(item));
  const skippedSlugs = new Set(items.filter(isSkippedPrice).map((item) => item.slug));
  console.log(`  跳过 ${skippedSlugs.size} 个含 ${[...SKIP_PRICE_TAGS].join('/')} 标签的物品，不抓取价格`);

  let prices = { fetchedAt: 0, items: {} };
  if (args.resume) {
    const existing = readJson(pricesPath);
    if (existing && existing.items && typeof existing.items === 'object') {
      const maxAgeMs = Math.max(0, args.maxAgeHours) * 60 * 60 * 1000;
      const now = Date.now();
      for (const [slug, entry] of Object.entries(existing.items)) {
        if (skippedSlugs.has(slug)) continue;
        if (entry && now - (Number(entry.updatedAt) || 0) <= maxAgeMs) {
          prices.items[slug] = entry;
        }
      }
      console.log(`  --resume：复用 ${Object.keys(prices.items).length} 条 ${args.maxAgeHours} 小时内的价格`);
    }
  }

  const targets = args.limit > 0 ? priceItems.slice(0, args.limit) : priceItems;
  const pending = targets.filter((item) => !prices.items[item.slug]);
  console.log(`[2/2] 获取全物品价格：共 ${targets.length} 个，待抓取 ${pending.length} 个（限速 ${args.rate} 次/秒，并发 ${args.workers}，预计约 ${formatDuration((pending.length / args.rate) * 1000)}）`);

  let fetched = 0;
  let failed = 0;
  let done = 0;
  let cursor = 0;
  const startedAt = Date.now();
  const SAVE_EVERY = 20;

  const worker = async () => {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= pending.length) break;
      const item = pending[index];
      try {
        prices.items[item.slug] = await fetchPriceForItem(item);
        fetched += 1;
      } catch (err) {
        failed += 1;
        console.error(`  [失败] ${item.slug}: ${err.message}`);
      }
      done += 1;
      if (done % SAVE_EVERY === 0) {
        prices.fetchedAt = Date.now();
        writeJson(pricesPath, prices);
        const elapsed = Date.now() - startedAt;
        const avg = elapsed / done;
        const remain = avg * (pending.length - done);
        console.log(`  进度 ${done}/${pending.length}，成功 ${fetched}，失败 ${failed}，预计剩余 ${formatDuration(remain)}`);
      }
    }
  };
  // 完整抓取前先保存上一轮的 prices.json，测试模式（--limit）不归档
  if (args.limit === 0) archivePreviousPrices(pricesPath);
  await Promise.all(Array.from({ length: Math.min(args.workers, pending.length || 1) }, () => worker()));

  if (args.limit === 0) {
    const validSlugs = new Set(priceItems.map((item) => item.slug));
    for (const slug of Object.keys(prices.items)) {
      if (!validSlugs.has(slug)) delete prices.items[slug];
    }
  }
  prices.fetchedAt = Date.now();
  writeJson(pricesPath, prices);
  console.log(`完成：成功 ${fetched} 个，失败 ${failed} 个，共保存 ${Object.keys(prices.items).length} 条价格到 ${pricesPath}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('任务失败：', err);
  process.exit(1);
});
