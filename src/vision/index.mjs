// 视觉：把图片变成一句中文描述，替换掉 [图片] 标签再进上下文。
//
// 为什么不让主模型直接看图：
//   1) DeepSeek 文本模型没有视觉，混搭视觉模型是必然选择
//   2) 先描述再进上下文，可以按图片内容做缓存，同一张表情包第二次几乎零成本
//   3) 描述是结构化的一句话，主模型不容易被画面细节带跑
//
// 安全：
//   URL 是外部可控输入（对方发什么你就下什么），所以拒绝内网/回环/云元数据地址，
//   限制大小、超时、重定向次数。allowPrivate 只在自测时打开。
import crypto from 'node:crypto';

const IMAGE_PROMPT = [
  '用中文一句话描述这张图片：画面主体、在做什么、什么场景。',
  '如果是表情包或梗图，说明它表达的情绪或梗。',
  '不超过 60 字，不要客套话，不要换行。'
].join('');

export function isPrivateHost(hostname) {
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host.includes(':')) return true; // IPv6 一律拒绝（图床不需要）
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function downloadImage(rawUrl, { maxBytes, timeoutMs, allowPrivate }) {
  let current = rawUrl;
  for (let hop = 0; hop <= 3; hop += 1) {
    const url = new URL(current);
    if (!/^https?:$/.test(url.protocol)) throw new Error('只允许 http/https');
    if (!allowPrivate && isPrivateHost(url.hostname)) throw new Error('拒绝内网地址');
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) throw new Error('重定向没有目标');
      current = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) throw new Error(`下载失败 ${response.status}`);
    const type = response.headers.get('content-type') || '';
    if (type && !/^image\//i.test(type)) throw new Error(`不是图片：${type}`);
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared && declared > maxBytes) throw new Error('图片过大');

    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('图片过大');
      }
      chunks.push(value);
    }
    return { buffer: Buffer.concat(chunks), type: type || 'image/jpeg' };
  }
  throw new Error('重定向过多');
}

// 极简并发限制：同时最多 N 张在识别
function createLimiter(limit) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= limit || waiting.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = waiting.shift();
    fn()
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      next();
    });
}

export function createVision(cfg, { log = () => {} } = {}) {
  const v = cfg.vision ?? {};
  const provider = v.provider ?? 'none';
  const enabled = provider === 'openai' && Boolean(v.baseUrl) && Boolean(v.model);
  const maxBytes = Number(v.maxBytes) || 8 * 1024 * 1024;
  const timeoutMs = Number(v.timeoutMs) || 15000;
  const maxImages = Math.max(1, Math.min(4, Number(v.maxImages) || 2));
  const limit = createLimiter(3);

  // 按图片内容做缓存：同一张图第二次直接命中
  const cache = new Map();
  const CACHE_MAX = 200;
  const CACHE_TTL = 6 * 60 * 60 * 1000;
  let warned = false;

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > CACHE_TTL) {
      cache.delete(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, hit);
    return hit.value;
  }

  function cacheSet(key, value) {
    cache.set(key, { value, at: Date.now() });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }

  async function describe(image, { hint = '' } = {}) {
    if (!enabled) return null;
    if (!image?.url) return null;
    if (!v.apiKey && !warned) {
      warned = true;
      log('[vision] 没有配置 API Key，图片只标注类型');
    }
    if (!v.apiKey) return null;

    try {
      const { buffer, type } = await downloadImage(image.url, {
        maxBytes,
        timeoutMs,
        allowPrivate: v.allowPrivate === true
      });
      const key = crypto.createHash('sha1').update(buffer).digest('hex');
      const cached = cacheGet(key);
      if (cached) return cached;

      const dataUrl = `data:${type};base64,${buffer.toString('base64')}`;
      const text = await limit(async () => {
        const response = await fetch(`${String(v.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${v.apiKey}` },
          body: JSON.stringify({
            model: v.model,
            max_tokens: 200,
            temperature: 0.2,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: hint ? `${IMAGE_PROMPT}\n（对话上文：${hint}）` : IMAGE_PROMPT },
                  { type: 'image_url', image_url: { url: dataUrl } }
                ]
              }
            ]
          }),
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          throw new Error(`视觉接口 ${response.status}：${detail.slice(0, 120)}`);
        }
        const body = await response.json();
        const content = body?.choices?.[0]?.message?.content;
        const joined = Array.isArray(content)
          ? content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
          : String(content ?? '');
        return joined.replace(/\s+/g, ' ').trim().slice(0, 120);
      });

      if (!text) return null;
      cacheSet(key, text);
      return text;
    } catch (error) {
      let host = '';
      try {
        host = new URL(image.url).host;
      } catch {
        host = '无效地址';
      }
      log(`[vision] 识别失败（${host}）：${error.message}`);
      return null;
    }
  }

  return { enabled, provider, maxImages, describe };
}

// 把描述替换回文本：图片段在消息里出现的顺序，和 images 数组一一对应，
// 所以按出现次序替换；没识别出来的保持原标签。
export function applyDescriptions(text, images, descriptions) {
  let index = 0;
  return String(text ?? '').replace(/\[(?:表情)?图片[^\]]*\]/g, (match) => {
    const description = descriptions[index];
    index += 1;
    return description ? `[图片：${description}]` : match;
  });
}
