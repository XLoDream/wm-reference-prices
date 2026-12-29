#!/usr/bin/env node
// 以 Rivenwm 工具名义获取未揭开裂罅 Mod 的在售订单，保存每个物品最低价的 10 位卖家
// 输出：riven-orders.json -> { fetchedAt, tool, source, platform, language, items: { [slug]: {...} } }

const fs = require('fs');
const path = require('path');

const API_BASE = 'https://api.warframe.market/v2';
const ASSET_BASE = 'https://warframe.market/static/assets/';
const USER_AGENT = 'Rivenwm/1.0.0';
const LANGUAGE = 'zh-hans';
const PLATFORM = 'pc';
const OUTPUT_FILE = 'riven-orders.json';
const TOP_SELLERS = 10;
const REQUEST_INTERVAL = 1000; // 1 秒 1 次请求

const TARGET_ITEMS = [
  { slug: 'rifle_riven_mod_veiled', name: '步枪裂罅 Mod （尚未揭开）', nameEn: 'Rifle Riven Mod (Veiled)' },
  { slug: 'melee_riven_mod_veiled', name: '近战裂罅 Mod （尚未揭开）', nameEn: 'Melee Riven Mod (Veiled)' },
  { slug: 'archgun_riven_mod_veiled', name: '曲翼枪械裂罅 Mod （尚未揭开）', nameEn: 'Archgun Riven Mod (Veiled)' },
  { slug: 'pistol_riven_mod_veiled', name: '手枪裂罅 Mod （尚未揭开）', nameEn: 'Pistol Riven Mod (Veiled)' },
  { slug: 'companion_weapon_riven_mod_veiled', name: '同伴武器裂罅 Mod (尚未揭开)', nameEn: 'Companion Weapon Riven Mod (Veiled)' },
  { slug: 'shotgun_riven_mod_veiled', name: '霰弹枪裂罅 Mod （尚未揭开）', nameEn: 'Shotgun Riven Mod (Veiled)' },
  { slug: 'kitgun_riven_mod_veiled', name: '组合枪裂罅 Mod （尚未揭开）', nameEn: 'Kitgun Riven Mod (Veiled)' },
  { slug: 'zaw_riven_mod_veiled', name: 'Zaw 裂罅 Mod （尚未揭开）', nameEn: 'Zaw Riven Mod (Veiled)' },
];

const STATUS_ORDER = { ingame: 0, online: 1, offline: 2 };

let lastRequestAt = 0;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(pathname, retries = 4) {
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const wait = lastRequestAt + REQUEST_INTERVAL - Date.now();
    if (wait > 0) await delay(wait);
    lastRequestAt = Date.now();
    try {
      const response = await fetch(API_BASE + pathname, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'User-Agent': USER_AGENT,
          Origin: 'https://warframe.market',
          Referer: 'https://warframe.market/',
          Language: LANGUAGE,
          Platform: PLATFORM,
          Crossplay: 'true',
        },
        signal: AbortSignal.timeout(30000),
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 5000;
        throw new Error(`HTTP 429 限流，等待 ${waitMs}ms`);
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

function pickTopSellers(orders) {
  const sellOrders = (Array.isArray(orders) ? orders : []).filter(
    (o) => o?.type === 'sell' && o.visible !== false && Number(o.platinum) > 0 && o.user
  );

  // 同一卖家可能有多条订单，只保留其最低价的一条
  const bestByUser = new Map();
  for (const order of sellOrders) {
    const key = order.user.id || order.user.ingameName || order.id;
    const prev = bestByUser.get(key);
    if (!prev || Number(order.platinum) < Number(prev.platinum)) {
      bestByUser.set(key, order);
    }
  }

  const sorted = [...bestByUser.values()].sort((a, b) => {
    const priceDiff = Number(a.platinum) - Number(b.platinum);
    if (priceDiff !== 0) return priceDiff;
    const statusDiff = (STATUS_ORDER[a.user.status] ?? 3) - (STATUS_ORDER[b.user.status] ?? 3);
    if (statusDiff !== 0) return statusDiff;
    return (Number(b.user.reputation) || 0) - (Number(a.user.reputation) || 0);
  });

  return {
    sellOrderCount: sellOrders.length,
    sellerCount: bestByUser.size,
    sellers: sorted.slice(0, TOP_SELLERS).map((order, index) => ({
      rank: index + 1,
      platinum: Number(order.platinum),
      quantity: Number(order.quantity) || 0,
      perTrade: Number(order.perTrade) || 0,
      subtype: order.subtype || '',
      orderId: order.id || '',
      createdAt: order.createdAt || '',
      updatedAt: order.updatedAt || '',
      user: {
        id: order.user.id || '',
        ingameName: order.user.ingameName || '',
        slug: order.user.slug || '',
        status: order.user.status || '',
        reputation: Number(order.user.reputation) || 0,
        platform: order.user.platform || '',
        crossplay: Boolean(order.user.crossplay),
        locale: order.user.locale || '',
        lastSeen: order.user.lastSeen || '',
        avatar: assetUrl(order.user.avatar || ''),
      },
    })),
  };
}

async function main() {
  const args = process.argv.slice(2);
  let outputPath = path.join(__dirname, OUTPUT_FILE);
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--output') outputPath = path.resolve(args[++i] || OUTPUT_FILE);
  }

  const result = {
    fetchedAt: Date.now(),
    tool: 'Rivenwm',
    source: API_BASE,
    platform: PLATFORM,
    language: LANGUAGE,
    items: {},
  };

  let failed = 0;
  for (const item of TARGET_ITEMS) {
    try {
      const orders = await request(`/orders/item/${encodeURIComponent(item.slug)}`);
      const summary = pickTopSellers(orders);
      result.items[item.slug] = {
        slug: item.slug,
        name: item.name,
        nameEn: item.nameEn,
        sellOrderCount: summary.sellOrderCount,
        sellerCount: summary.sellerCount,
        lowestPrice: summary.sellers.length ? summary.sellers[0].platinum : 0,
        sellers: summary.sellers,
      };
      const lowest = summary.sellers.length ? `${summary.sellers[0].platinum} 白金` : '无在售';
      console.log(`  ${item.name}：最低 ${lowest}，卖家 ${summary.sellerCount} 人，已保存前 ${summary.sellers.length} 人`);
    } catch (err) {
      failed += 1;
      console.error(`  [失败] ${item.slug}: ${err.message}`);
    }
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(`完成：已保存 ${Object.keys(result.items).length}/${TARGET_ITEMS.length} 个物品到 ${outputPath}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('任务失败：', err);
  process.exit(1);
});
