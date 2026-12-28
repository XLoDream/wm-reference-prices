#!/usr/bin/env node
// 获取 warframe-nexus 的 weapon-stores（赤毒/终幕武器商店轮换）并将武器名汉化为中文
// 北京时间每周一（信条轮换）、周二（终幕轮换）由工作流定时执行

const fs = require('fs');
const path = require('path');

const API_URL = 'https://warframe-nexus-zjm.onrender.com/api/weapon-stores';
const USER_AGENT = 'VoidBazaar/1.0.0';
const OUTPUT_FILE = 'weapon-stores.json';
const FETCH_TIMEOUT = 60000;
const MAX_RETRIES = 4;

// 官方中文武器名（来自 WFCD 物品数据 + Warframe 官方中文字符串表）
const WEAPON_ZH = {
  // 信条（Tenet）
  'Tenet Agendus': '信条·集议',
  'Tenet Arca Plasmor': '信条·弧电离子枪',
  'Tenet Cycron': '信条·循环离子枪',
  'Tenet Detron': '信条·德特昂',
  'Tenet Diplos': '信条·纵横双枪',
  'Tenet Envoy': '信条·典客',
  'Tenet Exec': '信条·枢密',
  'Tenet Ferrox': '信条·铁晶磁轨炮',
  'Tenet Flux Rifle': '信条·通量步枪',
  'Tenet Glaxion': '信条·冷冻光束步枪',
  'Tenet Grigori': '信条·格里高利',
  'Tenet Livia': '信条·莉薇娅',
  'Tenet Plinx': '信条·漫射者',
  'Tenet Quanta': '信条·量子切割器',
  'Tenet Spirex': '信条·斯派克斯',
  'Tenet Tetra': '信条·特拉',
  // 终幕（Coda）
  'Coda Bassocyst': '终幕·低音爆囊',
  'Coda Bubonico': '终幕·横痃重炮',
  'Coda Catabolyst': '终幕·异化者',
  'Coda Caustacyst': '终幕·灼蚀变体镰',
  'Coda Hema': '终幕·血肢',
  'Coda Hirudo': '终幕·蚂蟥',
  'Coda Mire': '终幕·米尔',
  'Coda Motovore': '终幕·噬轮',
  'Coda Pathocyst': '终幕·病囊飞刃',
  'Coda Pox': '终幕·脓痘',
  'Coda Sporothrix': '终幕·孢丝感染枪',
  'Coda Synapse': '终幕·突触生化枪',
  'Coda Tysis': '终幕·啐沫者',
  'Dual Coda Torxica': '终幕·孢蚀双枪',
};

const ELEMENT_ZH = {
  Heat: '火焰',
  Cold: '冰冻',
  Electricity: '电击',
  Toxin: '毒素',
  Magnetic: '磁力',
  Radiation: '辐射',
  Impact: '冲击',
  Puncture: '穿刺',
  Slash: '切割',
  Viral: '病毒',
  Corrosive: '腐蚀',
  Gas: '毒气',
  Blast: '爆炸',
  Void: '虚空',
  True: '真实',
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function localizeWeapon(enName) {
  const en = String(enName || '').trim();
  if (!en) return '';
  const exact = WEAPON_ZH[en];
  if (exact) return exact;
  const lower = en.toLowerCase();
  const match = Object.entries(WEAPON_ZH).find(([key]) => key.toLowerCase() === lower);
  return match ? match[1] : en;
}

function localizeElement(element) {
  const value = String(element || '').trim();
  if (!value) return '';
  return ELEMENT_ZH[value] || ELEMENT_ZH[value.toLowerCase()] || value;
}

function localizeOffers(offers) {
  return (Array.isArray(offers) ? offers : []).map((offer) => ({
    ...offer,
    zh: localizeWeapon(offer?.en),
    elementZh: localizeElement(offer?.element),
  }));
}

function localizeStore(store) {
  if (!store || typeof store !== 'object') return store;
  return {
    ...store,
    offers: localizeOffers(store.offers),
  };
}

async function fetchStores() {
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(API_URL, {
        headers: {
          Accept: 'application/json',
          'User-Agent': USER_AGENT,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (!payload || typeof payload !== 'object' || !payload.data) {
        throw new Error('返回结构缺少 data');
      }
      return payload;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES) {
        const waitMs = 5000 * attempt;
        console.error(`[重试 ${attempt}/${MAX_RETRIES}] ${err.message}，${waitMs}ms 后重试`);
        await delay(waitMs);
      }
    }
  }
  throw lastErr;
}

function parseArgs(argv) {
  const args = { input: '', output: path.join(__dirname, OUTPUT_FILE) };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--input') args.input = argv[++i] || '';
    else if (argv[i] === '--output') args.output = path.resolve(argv[++i] || OUTPUT_FILE);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let payload;
  if (args.input) {
    payload = JSON.parse(fs.readFileSync(path.resolve(args.input), 'utf8'));
  } else {
    payload = await fetchStores();
  }
  const data = payload.data || {};
  const output = {
    updatedAt: new Date().toISOString(),
    source: API_URL,
    data: {
      tenet: localizeStore(data.tenet),
      coda: localizeStore(data.coda),
    },
    meta: payload.meta || null,
  };
  fs.writeFileSync(args.output, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  const tenetCount = output.data.tenet?.offers?.length || 0;
  const codaCount = output.data.coda?.offers?.length || 0;
  console.log(`已保存 ${args.output}：信条 ${tenetCount} 件，终幕 ${codaCount} 件`);
}

main().catch((err) => {
  console.error('获取武器商店数据失败：', err?.message || err);
  process.exit(1);
});
