// 回复节奏：模型回完了不马上发，先"打字"一会儿。
//
// 三个参数：
//   replyDelayMinMs / replyDelayMaxMs  基础等待（这之间随机）
//   replyMsPerChar                     按字数加时间，长回答显得在敲
//   replyDelayCapMs                    上限，别让长文等太久
const DEFAULTS = {
  replyDelayMinMs: 1200,
  replyDelayMaxMs: 2000,
  replyMsPerChar: 12,
  replyDelayCapMs: 6000
};

export function computeReplyDelay(charCount, cfg = {}, random = Math.random) {
  const c = { ...DEFAULTS, ...(cfg ?? {}) };
  const min = Math.max(0, Number(c.replyDelayMinMs) || 0);
  const max = Math.max(min, Number(c.replyDelayMaxMs) || min);
  const perChar = Math.max(0, Number(c.replyMsPerChar) || 0);
  const cap = Math.max(min, Number(c.replyDelayCapMs) || min);
  const base = min + random() * (max - min);
  return Math.round(Math.min(cap, base + Math.max(0, charCount) * perChar));
}

// 分片等待：每 200ms 检查一次"这条回复还算不算数"，
// 用户在这期间又发了消息（或 reset 了），就立刻放弃，不必等满。
export async function paceReply(text, cfg, isStillWanted = () => true, sleepMs = 200) {
  const total = computeReplyDelay(String(text ?? '').length, cfg);
  let waited = 0;
  while (waited < total) {
    if (!isStillWanted()) return { sent: false, waited, total };
    const slice = Math.min(sleepMs, total - waited);
    await new Promise((r) => setTimeout(r, slice));
    waited += slice;
  }
  return { sent: isStillWanted(), waited, total };
}

export const PACING_DEFAULTS = DEFAULTS;
