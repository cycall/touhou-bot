// 主动搭话：每 5 分钟醒一次，条件全满足才掷骰子。
//
// 五个条件（缺一不可）：
//   1. 接管开着（不然只观察）
//   2. 角色自己的主动搭话开着
//   3. 在时间窗内
//   4. 今天次数还没用完
//   5. 对方安静够久，且上一条主动消息已经被回复过
// 不补发：进程关了就重新算，不做"欠你三条"这种事。
const DAY = 24 * 60 * 60 * 1000;

function minutesOf(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim());
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function dayKeyOf(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function inWindow(date, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  if (s === null || e === null) return true;
  const now = date.getHours() * 60 + date.getMinutes();
  return s <= e ? now >= s && now <= e : now >= s || now <= e;
}

export function startScheduler(ctx) {
  let timer = null;
  const { cfg, store } = ctx;

  async function runOnce() {
    if (!store.data.takeover) return { skipped: 'takeover' };
    const now = new Date();
    for (const session of store.listSessions()) {
      const character = store.character(session.characterId) ?? store.activeCharacter();
      if (!character || character.enabled === false || !character.proactive?.enabled) continue;
      if (session.awaitingReply) continue;
      if (!inWindow(now, character.proactive.windowStart, character.proactive.windowEnd)) continue;

      const key = dayKeyOf(now);
      if (session.dayKey !== key) {
        session.dayKey = key;
        session.dayCount = 0;
      }
      if (session.dayCount >= character.proactive.perDay) continue;

      const lastTouch = Math.max(session.lastUserAt || 0, session.lastBotAt || 0, session.lastProactiveAt || 0);
      const idleMinutes = (Date.now() - lastTouch) / 60000;
      if (idleMinutes < character.proactive.minIdleMinutes) continue;
      if (Math.random() > (Number(cfg.proactive.probability) || 0.35)) continue;

      const topics = character.proactive.topics ?? [];
      const topic = topics.length ? topics[Math.floor(Math.random() * topics.length)] : '';
      await speak(ctx, session, character, { topic, idleMinutes });
    }
    return { ok: true };
  }

  async function speak(ctx, session, character, { topic, idleMinutes }) {
    const { queue, llm, log } = ctx;
    try {
      await queue.run(session.userId, async (task) => {
        const messages = buildMessagesSafe(character, session, { topic, idleMinutes });
        const text = await llm.chat({
          messages,
          temperature: character.params?.temperature,
          maxTokens: character.params?.maxTokens,
          signal: task.signal
        });
        if (!task.isCurrent()) return;
        // 主动开口也要有打字间隔，不然像机器人推送
        const paced = await ctx.paceReply(text, cfg.chat, () => task.isCurrent());
        if (!paced.sent) return;
        await ctx.sendText(session.userId, text);
        session.awaitingReply = true;
        session.lastProactiveAt = Date.now();
        session.lastBotAt = Date.now();
        session.dayCount += 1;
        store.save();
        log(`[proactive] → ${session.userId}：${text.slice(0, 40)}`);
      });
    } catch (error) {
      log(`[proactive] 失败：${error.message}`);
    }
  }

  function buildMessagesSafe(character, session, opts) {
    // 延迟 import 会绕开循环依赖，这里直接内联构造更直白
    const { buildProactiveMessages } = ctx.promptApi;
    return buildProactiveMessages(character, session.history, {
      peer: { nickname: session.nickname, userId: session.userId },
      person: store.person(session.userId),
      topic: opts.topic,
      idleMinutes: opts.idleMinutes
    });
  }

  return {
    start() {
      if (!cfg.proactive.enabled) {
        ctx.log('[proactive] 未启用（config.proactive.enabled = false）');
        return;
      }
      const period = Math.max(60000, Number(cfg.proactive.tickMs) || 300000);
      ctx.log(`[proactive] 已启动，每 ${Math.round(period / 60000)} 分钟检查一次`);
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

export { DAY, inWindow, minutesOf };
