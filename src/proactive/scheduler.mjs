// 主动搭话 + 主动戳一戳
//
// 每 N 分钟醒一次，对每个会话判断：
//   1. 该戳一下吗？（闲置够久，或她说过话你一直没回）
//   2. 该说一句吗？（时间窗内、今天次数没用完、安静够久、上一条已被回复）
// 不补发：进程关了就重新算。
import { appendMessage } from '../chat/history.mjs';

const DAY = 24 * 60 * 60 * 1000;

function minutesOf(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function dayKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function inWindow(date, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  return s <= e ? now >= s && now <= e : now >= s || now <= e;
}

export function startScheduler(ctx) {
  let timer = null;
  const { cfg, store } = ctx;

  const pokeCfg = () => ({
    enabled: false,
    maxPerDay: 3,
    minGapMinutes: 120,
    minIdleMinutes: 90,
    probability: 0.5,
    ...(cfg.proactive?.poke ?? {})
  });

  function touchTime(session) {
    return Math.max(session.lastUserAt || 0, session.lastBotAt || 0, session.lastProactiveAt || 0, session.lastPokeAt || 0);
  }

  // 闲置够久，或者她主动说过话但你一直没回
  function pokeReason(session, now, poke) {
    const gapOk = now - (session.lastPokeAt || 0) >= Number(poke.minGapMinutes) * 60000;
    if (!gapOk) return '';
    const idleMinutes = (now - touchTime(session)) / 60000;
    if (session.awaitingReply && now - (session.lastProactiveAt || 0) >= Number(poke.minGapMinutes) * 60000) {
      return '没回她';
    }
    if (!session.awaitingReply && idleMinutes >= Number(poke.minIdleMinutes)) return '闲置';
    return '';
  }

  async function doPoke(session, reason) {
    const bot = ctx.getBot();
    if (!bot?.status.connected) return false;
    await bot.call('send_poke', { user_id: Number(session.userId) });
    appendMessage(session, 'assistant', '[戳一戳]');
    session.lastPokeAt = Date.now();
    session.pokeCount = (session.pokeCount || 0) + 1;
    store.save();
    ctx.log(`[poke] → ${session.userId} 戳了一下（${reason}）`);
    return true;
  }

  async function speak(session, character, { topic, idleMinutes }) {
    const { queue, llm } = ctx;
    try {
      await queue.run(session.userId, async (task) => {
        const messages = ctx.promptApi.buildProactiveMessages(character, session.history, {
          peer: { nickname: session.nickname, userId: session.userId },
          person: store.person(session.userId),
          topic,
          idleMinutes
        });
        const text = await llm.chat({
          messages,
          temperature: character.params?.temperature,
          maxTokens: character.params?.maxTokens,
          signal: task.signal
        });
        if (!task.isCurrent()) return;
        // 打字间隔，别像推送
        const paced = await ctx.paceReply(text, cfg.chat, () => task.isCurrent());
        if (!paced.sent) return;
        await ctx.sendText(session.userId, text);

        // 她说过的话要进历史，否则下一轮自己不记得
        appendMessage(session, 'assistant', text);
        session.awaitingReply = true;
        session.lastProactiveAt = Date.now();
        session.lastBotAt = Date.now();
        session.dayCount = (session.dayCount || 0) + 1;
        store.save();
        ctx.log(`[proactive] → ${session.userId}：${text.slice(0, 40)}`);
      });
    } catch (error) {
      ctx.log(`[proactive] 失败：${error.message}`);
    }
  }

  async function runOnce() {
    if (!store.data.takeover) return { skipped: 'takeover' };
    const now = new Date();
    const ts = now.getTime();
    const poke = pokeCfg();

    for (const session of store.listSessions()) {
      const character = store.character(session.characterId) ?? store.activeCharacter();
      if (!character || character.enabled === false || !character.proactive?.enabled) continue;
      if (!inWindow(now, character.proactive.windowStart, character.proactive.windowEnd)) continue;

      const key = dayKeyOf(now);
      if (session.dayKey !== key) {
        session.dayKey = key;
        session.dayCount = 0;
        session.pokeCount = 0;
      }

      // 1) 先看要不要戳一下
      if (poke.enabled && (session.pokeCount || 0) < Number(poke.maxPerDay)) {
        const reason = pokeReason(session, ts, poke);
        if (reason && Math.random() < Number(poke.probability)) {
          const sent = await doPoke(session, reason).catch((error) => {
            ctx.log(`[poke] 失败：${error.message}`);
            return false;
          });
          if (sent) continue;
        }
      }

      // 2) 再说一句
      if (session.awaitingReply) continue;
      if ((session.dayCount || 0) >= character.proactive.perDay) continue;
      const idleMinutes = (ts - touchTime(session)) / 60000;
      if (idleMinutes < character.proactive.minIdleMinutes) continue;
      if (Math.random() > (Number(cfg.proactive.probability) || 0.35)) continue;

      const topics = character.proactive.topics ?? [];
      const topic = topics.length ? topics[Math.floor(Math.random() * topics.length)] : '';
      await speak(session, character, { topic, idleMinutes });
    }
    return { ok: true };
  }

  return {
    start() {
      const pokeEnabled = cfg.proactive?.poke?.enabled === true;
      if (!cfg.proactive.enabled) {
        ctx.log(`[proactive] 未启用（config.proactive.enabled = false）${pokeEnabled ? '；戳一戳也随总开关关闭' : ''}`);
        return;
      }
      const period = Math.max(60000, Number(cfg.proactive.tickMs) || 300000);
      ctx.log(`[proactive] 已启动，每 ${Math.round(period / 60000)} 分钟检查一次${pokeEnabled ? '；戳一戳已开启' : ''}`);
      setTimeout(() => runOnce().catch(() => {}), 5000);
      timer = setInterval(() => runOnce().catch(() => {}), period);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    tick: runOnce
  };
}

export { DAY, minutesOf };
