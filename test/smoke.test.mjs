import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { splitReply } from '../src/chat/text.mjs';
import { trimHistory, appendMessage } from '../src/chat/history.mjs';
import { normalizeMessage, privatePokeText, isUsefulSummary } from '../src/message/normalize.mjs';
import { buildSystemPrompt, buildMessages } from '../src/chat/prompt.mjs';
import { parseCommand, runCommand } from '../src/message/commands.mjs';
import { UserQueue } from '../src/chat/queue.mjs';
import { normalizeCharacter, newSession, Store } from '../src/store.mjs';
import { inWindow, minutesOf, startScheduler } from '../src/proactive/scheduler.mjs';
import { startQzone } from '../src/qzone/publisher.mjs';
import { isPrivateHost, applyDescriptions } from '../src/vision/index.mjs';
import { computeReplyDelay, paceReply } from '../src/chat/pacing.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('splitReply：短句不切，长句按句号切', () => {
  assert.deepEqual(splitReply('你好', 300), ['你好']);
  const parts = splitReply('第一句话。第二句话。第三句话。', 6);
  assert.ok(parts.length >= 2);
  assert.equal(parts.join(''), '第一句话。第二句话。第三句话。');
});

test('splitReply：没有标点的超长句硬切', () => {
  const parts = splitReply('啊'.repeat(25), 10);
  assert.equal(parts.length, 3);
  assert.equal(parts.join('').length, 25);
});

test('trimHistory：按字符预算从最老的开始丢，但至少留两条', () => {
  const history = [];
  for (let i = 0; i < 20; i += 1) history.push({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(100) });
  const trimmed = trimHistory(history, { maxRounds: 15, maxChars: 350 });
  assert.ok(trimmed.length >= 2);
  assert.equal(trimmed.at(-1).content.length, 100);
});

test('normalizeMessage：数组消息带图片会单独挑出来', () => {
  const event = {
    self_id: 1,
    message: [
      { type: 'text', data: { text: '看这个' } },
      { type: 'image', data: { file: 'a.jpg', url: 'http://example.com/a.jpg', summary: '猫' } }
    ]
  };
  const { text, images } = normalizeMessage(event);
  assert.equal(text, '看这个[图片，文字摘要：猫]');
  assert.equal(images.length, 1);
  assert.equal(images[0].url, 'http://example.com/a.jpg');
});

test('normalizeMessage：CQ 码串也能解析，表情有中文名', () => {
  const { text } = normalizeMessage({ self_id: 1, message: '[CQ:face,id=14]早' });
  assert.equal(text, '[表情：微笑]早');
});

test('normalizeMessage：自己手打的 CQ 样文本不会被当成消息段', () => {
  const { text } = normalizeMessage({ self_id: 1, message: '&#91;不是段&#93;' });
  assert.equal(text, '[不是段]');
});

test('privatePokeText：只认私聊里戳自己', () => {
  const base = { post_type: 'notice', notice_type: 'notify', sub_type: 'poke', self_id: 100, user_id: 200, target_id: 100 };
  assert.ok(privatePokeText(base).includes('戳'));
  assert.equal(privatePokeText({ ...base, group_id: 1 }), '');
  assert.equal(privatePokeText({ ...base, target_id: 300 }), '');
});

test('buildSystemPrompt：人设、句数限制、禁忌都进去了', () => {
  const character = normalizeCharacter({
    name: '博丽灵梦',
    persona: '你是巫女。',
    style: { maxSentences: 2, taboos: ['不要用括号'] },
    relations: [{ target: '魔理沙', attitude: '损友' }]
  });
  const system = buildSystemPrompt(character, { peer: { nickname: '小明', userId: '123' } });
  assert.match(system, /博丽灵梦/);
  assert.match(system, /不超过 2 句/);
  assert.match(system, /不要用括号/);
  assert.match(system, /魔理沙：损友/);
  assert.match(system, /小明/);
});

test('buildMessages：示例对话排在历史前面', () => {
  const character = normalizeCharacter({
    name: 'A',
    examples: [{ user: 'u1', assistant: 'a1' }]
  });
  const messages = buildMessages(character, [{ role: 'user', content: '历史', at: 1 }]);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].content, 'u1');
  assert.equal(messages[2].content, 'a1');
  assert.equal(messages.at(-1).content, '历史');
});

test('parseCommand：全角和半角都认，普通聊天不认', () => {
  assert.deepEqual(parseCommand('!role 灵梦'), { name: 'role', args: '灵梦' });
  assert.deepEqual(parseCommand('！reset'), { name: 'reset', args: '' });
  assert.equal(parseCommand('在吗'), null);
  assert.equal(parseCommand('!'), null);
});

test('UserQueue：同一用户串行，不同用户并行', async () => {
  const queue = new UserQueue();
  const order = [];
  const a1 = queue.run('a', async () => {
    await sleep(30);
    order.push('a1');
  });
  const a2 = queue.run('a', async () => {
    order.push('a2');
  });
  const b1 = queue.run('b', async () => {
    order.push('b1');
  });
  await Promise.all([a1, a2, b1]);
  assert.deepEqual(order.filter((x) => x.startsWith('a')), ['a1', 'a2']);
  assert.ok(order.indexOf('b1') < order.indexOf('a1'));
});

test('UserQueue：reset 之后旧任务自己放弃', async () => {
  const queue = new UserQueue();
  let wrote = false;
  const running = queue.run('c', async (task) => {
    await sleep(40);
    if (!task.isCurrent()) return;
    wrote = true;
  });
  queue.reset('c');
  await running;
  assert.equal(wrote, false);
});

test('UserQueue：新消息进来时，正在生成的那条作废', async () => {
  const queue = new UserQueue();
  const events = [];
  const first = queue.run('u', async (task) => {
    await sleep(60);
    events.push('第一条 isCurrent=' + task.isCurrent());
  });
  await sleep(15);
  queue.touch('u'); // 用户又发了一条
  await first;
  assert.deepEqual(events, ['第一条 isCurrent=false']);
});

test('UserQueue：连发三条只保留最后一条的回复', async () => {
  const queue = new UserQueue();
  const replied = [];
  for (let i = 1; i <= 3; i += 1) {
    queue.run('u', async (task) => {
      await sleep(80);
      if (!task.isCurrent()) return;
      replied.push(i);
    });
    await sleep(5);
    if (i < 3) queue.touch('u');
  }
  await sleep(400);
  assert.deepEqual(replied, [3]);
});

test('normalizeCharacter：空输入也能得到一个合法角色', () => {
  const character = normalizeCharacter({});
  assert.equal(character.name, '无名');
  assert.ok(character.id);
  assert.equal(character.style.maxSentences, 2);
  assert.deepEqual(character.examples, []);
});

test('newSession：字段齐全', () => {
  const session = newSession('42');
  assert.equal(session.userId, '42');
  assert.deepEqual(session.history, []);
  assert.equal(session.awaitingReply, false);
});

test('appendMessage：空内容不写', () => {
  const session = newSession('1');
  appendMessage(session, 'user', '   ');
  assert.equal(session.history.length, 0);
  appendMessage(session, 'user', '在吗');
  assert.equal(session.history.length, 1);
});

test('inWindow：跨零点的窗口也成立', () => {
  assert.equal(minutesOf('22:30'), 1350);
  const night = new Date(2026, 0, 1, 23, 30);
  assert.equal(inWindow(night, '22:00', '06:00'), true);
  const noon = new Date(2026, 0, 1, 12, 0);
  assert.equal(inWindow(noon, '22:00', '06:00'), false);
  assert.equal(inWindow(noon, '10:00', '22:00'), true);
});

// ---- 人物档案：她把你当成谁 ----
test('buildSystemPrompt：有单人档案时，称呼 / 身份 / 态度都进提示词', () => {
  const character = normalizeCharacter({ name: '博丽灵梦', persona: '巫女。', peerDefault: '默认是路人' });
  const system = buildSystemPrompt(character, {
    person: { qq: '12345678', name: '小明', identity: '她默许的老朋友', attitude: '比对普通人耐心' },
    peer: { nickname: 'QQ昵称', userId: '12345678' }
  });
  assert.match(system, /【你面前这个人】/);
  assert.match(system, /称呼：小明/);
  assert.match(system, /他是：她默许的老朋友/);
  assert.match(system, /你对他的态度：比对普通人耐心/);
  assert.doesNotMatch(system, /默认是路人/);
});

test('buildSystemPrompt：没有档案时退回角色的默认设定', () => {
  const character = normalizeCharacter({ name: '博丽灵梦', peerDefault: '一个偶尔来神社的普通人类' });
  const system = buildSystemPrompt(character, { peer: { nickname: '路人甲' } });
  assert.match(system, /他是：一个偶尔来神社的普通人类/);
  assert.match(system, /称呼：路人甲/);
});

test('parseCommand：!1 这种数字快捷指令也认', () => {
  assert.deepEqual(parseCommand('!1'), { name: '1', args: '' });
  assert.deepEqual(parseCommand('！12'), { name: '12', args: '' });
});

test('normalizeCharacter：快捷词和默认人设都保留', () => {
  const character = normalizeCharacter({ name: 'A', shortcut: 'lm', peerDefault: '路人' });
  assert.equal(character.shortcut, 'lm');
  assert.equal(character.peerDefault, '路人');
});

test('Store：人物档案能增删查，QQ 不合法会拒绝', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touhou-store-'));
  const store = new Store(path.join(dir, 'db.json'));
  store.upsertPerson({ qq: '12345678', name: '小明', identity: '老朋友', attitude: '耐心', note: '主号' });
  assert.equal(store.person('12345678').name, '小明');
  assert.equal(store.listPeople().length, 1);
  assert.throws(() => store.upsertPerson({ qq: '' }), /QQ/);
  store.upsertPerson({ qq: '12345678', name: '改了名字' });
  assert.equal(store.person('12345678').name, '改了名字');
  assert.equal(store.person('12345678').identity, '老朋友', '没传的字段保持不变');
  store.removePerson('12345678');
  assert.equal(store.listPeople().length, 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Store：findCharacter 认快捷词', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touhou-store2-'));
  const store = new Store(path.join(dir, 'db.json'));
  store.upsertCharacter({ name: '博丽灵梦', aliases: ['灵梦'], shortcut: 'lm' });
  assert.equal(store.findCharacter('lm')?.name, '博丽灵梦');
  assert.equal(store.findCharacter('灵梦')?.name, '博丽灵梦');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 视觉 ----
test('isPrivateHost：内网/回环/云元数据都拒绝，公网图床放行', () => {
  for (const host of ['127.0.0.1', 'localhost', '10.1.2.3', '172.20.0.1', '192.168.1.5', '169.254.169.254', '::1', '100.64.0.1']) {
    assert.equal(isPrivateHost(host), true, `${host} 应该被拒绝`);
  }
  for (const host of ['8.8.8.8', 'gchat.qpic.cn', 'multimedia.nt.qq.com.cn']) {
    assert.equal(isPrivateHost(host), false, `${host} 应该放行`);
  }
});

test('applyDescriptions：按出现顺序替换，没识别的保持原标签', () => {
  const text = '看这个[图片]还有这个[图片，文字摘要：猫]';
  const out = applyDescriptions(text, [{}, {}, {}], ['一只白猫', null, '一张截图']);
  assert.equal(out, '看这个[图片：一只白猫]还有这个[图片，文字摘要：猫]');
});

test('isUsefulSummary：QQ 的废话摘要不算信息，真摘要才算', () => {
  for (const junk of ['图片', '动画表情', '表情', 'image', 'a.jpg', 'deadbeefdeadbeef', '']) {
    assert.equal(isUsefulSummary(junk), false, `「${junk}」不该当成有效摘要`);
  }
  for (const real of ['一只白猫', '截图：数学题', '猫猫头']) {
    assert.equal(isUsefulSummary(real), true, `「${real}」应该算有效摘要`);
  }
});

test('normalizeMessage：summary 是「图片」时不写进标签，交给视觉', () => {
  const { text, images } = normalizeMessage({
    self_id: 1,
    message: [{ type: 'image', data: { file: 'a.jpg', url: 'http://x/y.jpg', summary: '图片' } }]
  });
  assert.equal(text, '[图片]');
  assert.equal(images[0].summary, '', '废话摘要要被清空，否则会跳过视觉');
});

// ---- 主动搭话 ----
test('主动搭话：条件满足时开口一次，之后等她回复就不再开口', async () => {
  const sent = [];
  const session = {
    userId: '1', nickname: '小明', history: [],
    lastUserAt: Date.now() - 2 * 60 * 60 * 1000, lastBotAt: 0, lastProactiveAt: 0,
    awaitingReply: false, dayKey: '', dayCount: 0
  };
  const character = normalizeCharacter({
    name: '博丽灵梦',
    proactive: { enabled: true, windowStart: '00:00', windowEnd: '23:59', perDay: 2, minIdleMinutes: 60, topics: ['吐槽香火钱'] }
  });
  const ctx = {
    cfg: { proactive: { enabled: true, tickMs: 1000, probability: 1 } },
    store: {
      data: { takeover: true },
      listSessions: () => [session],
      character: () => character,
      activeCharacter: () => character,
      person: () => null,
      save: () => {}
    },
    log: () => {},
    promptApi: { buildProactiveMessages: () => [{ role: 'system', content: 'x' }] },
    queue: { run: (id, fn) => fn({ signal: null, isCurrent: () => true }) },
    llm: { chat: async () => '今天一个人都没有，香火钱也是零。' },
    paceReply: async () => ({ sent: true, waited: 0, total: 0 }),
    sendText: async (userId, text) => sent.push([userId, text])
  };
  const scheduler = startScheduler(ctx);
  await scheduler.tick();
  assert.equal(sent.length, 1, '应该主动说一句');
  assert.equal(session.dayCount, 1);
  assert.equal(session.awaitingReply, true);

  await scheduler.tick();
  assert.equal(sent.length, 1, '还没回复，不该再开口');
});

test('主动搭话：接管关着时一句都不说', async () => {
  let sent = 0;
  const session = {
    userId: '2', history: [], lastUserAt: 0, lastBotAt: 0, lastProactiveAt: 0,
    awaitingReply: false, dayKey: '', dayCount: 0
  };
  const character = normalizeCharacter({ name: 'A', proactive: { enabled: true, perDay: 2 } });
  const ctx = {
    cfg: { proactive: { enabled: true, probability: 1 } },
    store: {
      data: { takeover: false },
      listSessions: () => [session],
      character: () => character,
      activeCharacter: () => character,
      person: () => null,
      save: () => {}
    },
    log: () => {},
    promptApi: { buildProactiveMessages: () => [] },
    queue: { run: (id, fn) => fn({ signal: null, isCurrent: () => true }) },
    llm: { chat: async () => 'x' },
    paceReply: async () => ({ sent: true, waited: 0, total: 0 }),
    sendText: async () => { sent += 1; }
  };
  await startScheduler(ctx).tick();
  assert.equal(sent, 0);
});

// ---- 回复节奏 ----
test('computeReplyDelay：区间随机 + 按字数加时 + 有上限', () => {
  const cfg = { replyDelayMinMs: 1200, replyDelayMaxMs: 2000, replyMsPerChar: 10, replyDelayCapMs: 3000 };
  assert.equal(computeReplyDelay(10, cfg, () => 0), 1300, '最小值 + 字数加时');
  assert.equal(computeReplyDelay(10, cfg, () => 1), 2100, '最大值 + 字数加时');
  assert.equal(computeReplyDelay(1000, cfg, () => 0.5), 3000, '被上限截住');
  assert.equal(computeReplyDelay(0, {}, () => 0), 1200, '不传配置时用默认 1.2 秒');
  assert.equal(
    computeReplyDelay(0, { replyDelayMinMs: 0, replyDelayMaxMs: 0, replyMsPerChar: 0, replyDelayCapMs: 0 }, () => 0),
    0,
    '全填 0 就是立即发'
  );
});

test('paceReply：等待期间不需要了会立刻放弃，不会等满', async () => {
  let wanted = true;
  const started = Date.now();
  const running = paceReply(
    'x'.repeat(10),
    { replyDelayMinMs: 5000, replyDelayMaxMs: 5000, replyMsPerChar: 0, replyDelayCapMs: 5000 },
    () => wanted,
    50
  );
  setTimeout(() => { wanted = false; }, 120);
  const result = await running;
  assert.equal(result.sent, false);
  assert.ok(Date.now() - started < 1500, `应该很快放弃，实际 ${Date.now() - started}ms`);
});

test('paceReply：没人打断就等满再发', async () => {
  const started = Date.now();
  const result = await paceReply('你好', {
    replyDelayMinMs: 300,
    replyDelayMaxMs: 300,
    replyMsPerChar: 10,
    replyDelayCapMs: 5000
  });
  assert.equal(result.sent, true);
  const waited = Date.now() - started;
  assert.ok(waited >= 300, `至少等 300ms，实际 ${waited}ms`);
});

// ---- 快捷词指令 ----
test('指令：!lm 这类快捷词能切角色', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touhou-shortcut-'));
  const store = new Store(path.join(dir, 'db.json'));
  store.upsertCharacter({ name: '博丽灵梦', aliases: ['灵梦'], shortcut: 'lm' });
  store.upsertCharacter({ name: '十六夜咲夜', aliases: ['咲夜'], shortcut: 'sy' });
  const session = newSession('1');
  let replied = '';
  await runCommand(
    { name: 'sy', args: '' },
    {
      store,
      session,
      userId: '1',
      isOwner: false,
      reply: async (text) => { replied = text; },
      queueReset: () => {},
      getBot: () => null
    }
  );
  assert.equal(store.character(session.characterId).name, '十六夜咲夜');
  assert.match(replied, /现在是十六夜咲夜/);

  await runCommand(
    { name: 'nope', args: '' },
    { store, session, userId: '1', isOwner: false, reply: async (t) => { replied = t; }, queueReset: () => {}, getBot: () => null }
  );
  assert.match(replied, /没有这个指令/);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 主动搭话写历史 ----
test('主动搭话说的话要进历史', async () => {
  const sent = [];
  const session = {
    userId: '1', nickname: '小明', history: [],
    lastUserAt: Date.now() - 3 * 60 * 60 * 1000, lastBotAt: 0, lastProactiveAt: 0, lastPokeAt: 0,
    awaitingReply: false, dayKey: '', dayCount: 0, pokeCount: 0
  };
  const character = normalizeCharacter({
    name: '博丽灵梦',
    proactive: { enabled: true, windowStart: '00:00', windowEnd: '23:59', perDay: 2, minIdleMinutes: 60, topics: ['吐槽香火钱'] }
  });
  const ctx = {
    cfg: { proactive: { enabled: true, probability: 1 } },
    store: {
      data: { takeover: true },
      listSessions: () => [session],
      character: () => character,
      activeCharacter: () => character,
      person: () => null,
      save: () => {}
    },
    log: () => {},
    promptApi: { buildProactiveMessages: () => [{ role: 'system', content: 'x' }] },
    queue: { run: (id, fn) => fn({ signal: null, isCurrent: () => true }) },
    llm: { chat: async () => '今天一个人都没有。' },
    paceReply: async () => ({ sent: true, waited: 0, total: 0 }),
    sendText: async (userId, text) => sent.push([userId, text])
  };
  await startScheduler(ctx).tick();
  assert.equal(sent.length, 1);
  assert.equal(session.history.length, 1, '主动说的话要写回历史');
  assert.equal(session.history[0].role, 'assistant');
  assert.equal(session.history[0].content, '今天一个人都没有。');
});

// ---- 戳一戳 ----
function pokeCtx(session, character, extra = {}) {
  const calls = [];
  const ctx = {
    cfg: {
      proactive: {
        enabled: true,
        probability: 0,
        poke: { enabled: true, maxPerDay: 3, minGapMinutes: 0, minIdleMinutes: 0, probability: 1 }
      }
    },
    store: {
      data: { takeover: true },
      listSessions: () => [session],
      character: () => character,
      activeCharacter: () => character,
      person: () => null,
      save: () => {}
    },
    log: () => {},
    promptApi: { buildProactiveMessages: () => [] },
    queue: { run: (id, fn) => fn({ signal: null, isCurrent: () => true }) },
    llm: { chat: async () => '不该走到这里' },
    paceReply: async () => ({ sent: true, waited: 0, total: 0 }),
    sendText: async () => { calls.push(['sendText']); },
    getBot: () => ({ status: { connected: true }, call: async (action, params) => { calls.push([action, params]); } })
  };
  return { ctx: { ...ctx, ...extra }, calls };
}

test('戳一戳：她说过话你没回，就会戳一下，并写进历史', async () => {
  const session = {
    userId: '2384067175', history: [],
    lastUserAt: Date.now() - 60 * 60 * 1000,
    lastBotAt: Date.now() - 40 * 60 * 1000,
    lastProactiveAt: Date.now() - 40 * 60 * 1000,
    lastPokeAt: 0,
    awaitingReply: true,
    dayKey: '', dayCount: 0, pokeCount: 0
  };
  const character = normalizeCharacter({
    name: '博丽灵梦',
    proactive: { enabled: true, windowStart: '00:00', windowEnd: '23:59', perDay: 2, minIdleMinutes: 60 }
  });
  const { ctx, calls } = pokeCtx(session, character);
  await startScheduler(ctx).tick();
  assert.equal(calls[0]?.[0], 'send_poke');
  assert.equal(calls[0][1].user_id, 2384067175);
  assert.equal(session.pokeCount, 1);
  assert.equal(session.history.at(-1).content, '[戳一戳]');
  assert.equal(calls.filter((c) => c[0] === 'sendText').length, 0, '戳一下就不该再说一句');
});

test('戳一戳：一天到上限就不戳了', async () => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const session = {
    userId: '1', history: [],
    lastUserAt: Date.now() - 60 * 60 * 1000, lastBotAt: 0, lastProactiveAt: Date.now() - 40 * 60 * 1000,
    lastPokeAt: 0, awaitingReply: true, dayKey: today, dayCount: 0, pokeCount: 3
  };
  const character = normalizeCharacter({
    name: 'A',
    proactive: { enabled: true, windowStart: '00:00', windowEnd: '23:59', perDay: 2, minIdleMinutes: 60 }
  });
  const { ctx, calls } = pokeCtx(session, character);
  await startScheduler(ctx).tick();
  assert.equal(calls.length, 0);
});

// ---- 说说 ----
test('说说：按角色口吻写一条，带上可见范围，落库计数', async () => {
  const calls = [];
  const character = normalizeCharacter({ name: '十六夜咲夜', persona: '红魔馆的女仆长。' });
  const store = {
    data: { takeover: true, qzone: { dayKey: '', count: 0, lastAt: 0, lastTid: '', lastContent: '' } },
    activeCharacter: () => character,
    save: () => {}
  };
  const ctx = {
    cfg: { qzone: { enabled: true, perDay: 1, windowStart: '00:00', windowEnd: '23:59', ugcRight: 64, probability: 1 } },
    store,
    log: () => {},
    llm: { chat: async ({ messages }) => { calls.push(['llm', messages[0].content]); return '今天红茶煮得刚好。'; } },
    getBot: () => ({ status: { connected: true }, call: async (action, params) => { calls.push([action, params]); return { tid: 'T1' }; } })
  };
  const qzone = startQzone(ctx);
  const result = await qzone.tick();
  assert.equal(result.content, '今天红茶煮得刚好。');
  const send = calls.find((c) => c[0] === 'send_qzone_msg');
  assert.ok(send, '应该调用 send_qzone_msg');
  assert.equal(send[1].content, '今天红茶煮得刚好。');
  assert.equal(send[1].ugc_right, 64);
  assert.equal(store.data.qzone.count, 1);
  const prompt = calls.find((c) => c[0] === 'llm')[1];
  assert.match(prompt, /十六夜咲夜/);
  assert.match(prompt, /说说/);
});
