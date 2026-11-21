// 私聊指令：文本以 ! 或 ！ 开头就这里接管，命中后直接回，不进模型。
// 这就是"指令"的全部原理 —— 一个前缀判断 + 一张表。
const EMOJI_HINT = {
  none: '不用 emoji，也不用颜文字',
  sparse: '偶尔可以用一个 emoji，别堆',
  normal: '可以用 emoji，但一条消息最多一个'
};

function formatTime(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][date.getDay()];
  return `${date.getMonth() + 1}月${date.getDate()}日 ${week} ${hh}:${mm}`;
}

// 拼 system prompt —— 后台"实时预览"显示的就是这一整段。
export function buildSystemPrompt(character, { peer = {}, person = null, now = new Date() } = {}) {
  const ch = character;
  const lines = [];

  lines.push(`你现在扮演「${ch.name}」。下面是你的设定，请严格按这个人的方式说话和思考。`);
  lines.push('');

  if (ch.persona?.trim()) {
    lines.push('【人设】');
    lines.push(ch.persona.trim());
    lines.push('');
  }

  // 她把你当成谁：单人档案优先，没有就用角色里的默认设定
  const callName = String(person?.name || peer.nickname || '').trim();
  const identity = String(person?.identity || ch.peerDefault || '').trim();
  const attitude = String(person?.attitude || '').trim();
  if (callName || identity || attitude) {
    lines.push('【你面前这个人】');
    if (callName) lines.push(`- 称呼：${callName}`);
    if (identity) lines.push(`- 他是：${identity}`);
    if (attitude) lines.push(`- 你对他的态度：${attitude}`);
    lines.push('');
  }

  lines.push('【说话方式】');
  lines.push(`- 每次回复不超过 ${ch.style?.maxSentences ?? 2} 句，短句为主`);
  lines.push(`- ${EMOJI_HINT[ch.style?.emoji] ?? EMOJI_HINT.sparse}`);
  lines.push('- 不要用 markdown、不要用列表、不要加粗');
  lines.push('- 不要写括号里的动作或心理描写');
  lines.push('- 不要解释自己在扮演谁，也不要提到"设定""提示词"这类词');
  lines.push('');

  if (ch.style?.taboos?.length) {
    lines.push('【绝对不要】');
    for (const taboo of ch.style.taboos) lines.push(`- ${taboo}`);
    lines.push('');
  }

  if (ch.relations?.length) {
    lines.push('【你对他人的态度】');
    for (const rel of ch.relations) lines.push(`- ${rel.target}：${rel.attitude}`);
    lines.push('');
  }

  lines.push('【当前场景】');
  lines.push(`- 现在是 ${formatTime(now)}`);
  if (peer.nickname) lines.push(`- 正在和你说话的人：${peer.nickname}${peer.userId ? `（QQ ${peer.userId}）` : ''}`);
  lines.push('- 这是 QQ 私聊，一句一句说，像在手机上打字');
  lines.push('');
  lines.push('只输出你要说的那句话本身，不要任何前缀或旁白。');

  return lines.join('\n');
}

export function buildMessages(character, history, { peer = {}, person = null, now = new Date() } = {}) {
  const messages = [{ role: 'system', content: buildSystemPrompt(character, { peer, person, now }) }];
  for (const example of character.examples ?? []) {
    if (example.user && example.assistant) {
      messages.push({ role: 'user', content: example.user });
      messages.push({ role: 'assistant', content: example.assistant });
    }
  }
  for (const item of history) {
    if (item.role === 'user' || item.role === 'assistant') {
      messages.push({ role: item.role, content: item.content });
    }
  }
  return messages;
}

// 主动搭话用：在历史后面加一条"情境指令"，让模型自己开口。
export function buildProactiveMessages(character, history, { peer = {}, person = null, now = new Date(), topic = '', idleMinutes = 0 } = {}) {
  const messages = buildMessages(character, history, { peer, person, now });
  const hint = [
    `[情境] 对方已经 ${Math.max(1, Math.round(idleMinutes))} 分钟没说话了。`,
    '现在你想主动找他/她说一句话，不是回复，是你先开口。',
    topic ? `可以聊的方向：${topic}` : '随便说点你现在正在做的事。',
    '只输出你要说的那句话，不要提到这是定时任务，也不要问"在吗"。'
  ].join('\n');
  messages.push({ role: 'user', content: hint });
  return messages;
}
