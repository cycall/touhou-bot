// 配置读写：config.json 有默认值兜底，缺字段不会崩。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 允许用环境变量换一份配置/数据（自测时用，平时不用管）
export const CONFIG_PATH = process.env.TOUHOU_CONFIG
  ? path.resolve(process.env.TOUHOU_CONFIG)
  : path.join(ROOT, 'config.json');
export const DATA_DIR = process.env.TOUHOU_DATA_DIR
  ? path.resolve(process.env.TOUHOU_DATA_DIR)
  : path.join(ROOT, 'data');
export const DB_PATH = process.env.TOUHOU_DB ? path.resolve(process.env.TOUHOU_DB) : path.join(DATA_DIR, 'db.json');

export const DEFAULTS = {
  web: { host: '127.0.0.1', port: 3200 },
  snowluma: { home: 'C:\\SnowLuma', uin: '' },
  llm: {
    provider: 'mock',
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 1.1,
    maxTokens: 900,
    timeoutMs: 60000,
    retries: 1
  },
  chat: {
    maxRounds: 15,
    maxChars: 24000,
    maxReplyChars: 300,
    replyDelayMinMs: 1200,
    replyDelayMaxMs: 2000,
    replyMsPerChar: 12,
    replyDelayCapMs: 6000
  },
  access: { ownerQQ: 0, allowPrivate: [], replyToUnknown: false },
  proactive: {
    enabled: false,
    tickMs: 300000,
    probability: 0.35,
    poke: {
      enabled: false,
      maxPerDay: 3,
      minGapMinutes: 120,
      minIdleMinutes: 90,
      probability: 0.5
    }
  },
  qzone: {
    enabled: false,
    perDay: 1,
    windowStart: '10:00',
    windowEnd: '22:00',
    ugcRight: 1,
    imageDir: '',
    tickMs: 600000,
    probability: 0.15
  },
  vision: {
    provider: 'none',
    baseUrl: '',
    apiKey: '',
    model: '',
    maxImages: 2,
    maxBytes: 8388608,
    timeoutMs: 15000,
    allowPrivate: false
  }
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function merge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch ?? {})) {
    out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  }
  return out;
}

export function readJSON(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return fallback;
  }
}

// 原子写：先写临时文件再 rename，断电不会留半个 JSON。
export function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function loadConfig(file = CONFIG_PATH) {
  const cfg = merge(DEFAULTS, readJSON(file, {}) ?? {});
  if (!fs.existsSync(file)) writeJSON(file, cfg);
  return cfg;
}

export function saveConfig(cfg, file = CONFIG_PATH) {
  writeJSON(file, cfg);
}
