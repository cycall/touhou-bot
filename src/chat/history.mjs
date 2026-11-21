// 历史：存最近若干轮，按"轮数 + 字符预算"双向裁剪。
// 裁剪时优先保住最新的一轮 —— 单个最新轮次超预算也留着，否则模型会忘记当前问题。
export function appendMessage(session, role, content) {
  const text = String(content ?? '').trim();
  if (!text) return;
  session.history.push({ role, content: text, at: Date.now() });
  // 兜底上限，防止跑几个月撑爆 JSON
  if (session.history.length > 600) session.history.splice(0, session.history.length - 600);
}

export function trimHistory(history, { maxRounds = 15, maxChars = 24000 } = {}) {
  const list = Array.isArray(history) ? history.slice(-(maxRounds * 2 + 2)) : [];
  let chars = list.reduce((n, m) => n + (m.content?.length ?? 0), 0);
  while (chars > maxChars && list.length > 2) {
    const dropped = list.shift();
    chars -= dropped.content?.length ?? 0;
  }
  return list;
}

export function clearHistory(session) {
  session.history = [];
  session.awaitingReply = false;
}
