// 发说说（QQ 空间）
//
// 每天在时间窗内随机发一条，内容由角色自己写。
// 走 SnowLuma 的 send_qzone_msg：content + 可选 images + ugc_right。
import fs from 'node:fs';
import path from 'node:path';

function minutesOf(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function inWindow(date, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  return s <= e ? now >= s && now <= e : now >= s || now <= e;
}

function dayKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function formatTime(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}

const POST_PROMPT = (character, now) =>
  [
    `你现在扮演「${character.name}」。`,
    '请以她的口吻，写一条要发在 QQ 空间里的说说。',
    '',
    '要求：',
    '- 1 到 2 句，写眼下的一件小事或一点心情，不要提问，不要 @ 任何人',
    '- 不用 emoji，不用话题标签，不要写"今天也是元气满满的一天"这种套话',
    '- 不要提到 AI、设定、提示词，也不要复述和某人的私聊内容',
    `- 现在是 ${formatTime(now)}`,
    '',
    '只输出说说正文，不要引号，不要任何前缀。'
  ].join('\n');

function listImages(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => /\.(jpg|jpeg|png|webp|gif)$/i.test(name))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function toFileUrl(file) {
  return 'file:///' + file.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function startQzone(ctx) {
  const { cfg, store } = ctx;
  const c = () => ({ enabled: false, perDay: 1, windowStart: '10:00', windowEnd: '22:00', ugcRight: 1, imageDir: '', tickMs: 600000, probability: 1, ...(cfg.qzone ?? {}) });

  function state() {
    if (!store.data.qzone) store.data.qzone = { dayKey: '', count: 0, lastAt: 0, lastTid: '', lastContent: '' };
    return store.data.qzone;
  }

  async function publish({ force = false } = {}) {
    const conf = c();
    const character = store.activeCharacter();
    if (!character) throw new Error('没有可用角色');
    const bot = ctx.getBot();
    if (!bot?.status.connected) throw new Error('SnowLuma 未连接');

    const messages = [{ role: 'system', content: POST_PROMPT(character, new Date()) }];
    const raw = await ctx.llm.chat({ messages, temperature: 1.0, maxTokens: 200 });
    const content = raw.replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!content) throw new Error('模型没写出内容');

    const params = { content, ugc_right: Number(conf.ugcRight) || 1 };
    const files = conf.imageDir ? listImages(conf.imageDir) : [];
    if (files.length && Math.random() < 0.5) {
      params.images = [toFileUrl(files[Math.floor(Math.random() * files.length)])];
    }

    const result = await bot.call('send_qzone_msg', params, { timeoutMs: 60000 });
    const tid = String(result?.tid ?? result?.id ?? '');
    const s = state();
    s.dayKey = dayKeyOf(new Date());
    s.count = (s.count || 0) + 1;
    s.lastAt = Date.now();
    s.lastTid = tid;
    s.lastContent = content;
    store.save();
    ctx.log(`[qzone] 已发布${force ? '（手动）' : ''}：${content.slice(0, 40)}${tid ? ` tid=${tid}` : ''}`);
    return { content, tid, images: params.images?.length ?? 0 };
  }

  async function runOnce() {
    const conf = c();
    if (!conf.enabled) return { skipped: 'disabled' };
    if (!store.data.takeover) return { skipped: 'takeover' };
    const now = new Date();
    if (!inWindow(now, conf.windowStart, conf.windowEnd)) return { skipped: 'window' };

    const s = state();
    const key = dayKeyOf(now);
    if (s.dayKey === key && (s.count || 0) >= Number(conf.perDay)) return { skipped: 'quota' };
    if (s.dayKey !== key) {
      s.dayKey = key;
      s.count = 0;
    }
    // 每个 tick 都有机会，靠概率摊平到一天里
    if (Math.random() > Number(conf.probability ?? 1)) return { skipped: 'chance' };

    try {
      return await publish();
    } catch (error) {
      ctx.log(`[qzone] 发布失败：${error.message}`);
      return { error: error.message };
    }
  }

  let timer = null;
  return {
    start() {
      const conf = c();
      if (!conf.enabled) {
        ctx.log('[qzone] 未启用');
        return;
      }
      const period = Math.max(60000, Number(conf.tickMs) || 600000);
      ctx.log(`[qzone] 已启动，每 ${Math.round(period / 60000)} 分钟看一次，每天最多 ${conf.perDay} 条，权限 ${conf.ugcRight}`);
      timer = setInterval(() => runOnce().catch(() => {}), period);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick: runOnce,
    publish
  };
}
