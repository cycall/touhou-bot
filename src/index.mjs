// 装配：配置 → 存储 → 后台 → 连 SnowLuma → 处理私聊。
import net from 'node:net';
import { loadConfig, DB_PATH } from './config.mjs';
import { Store } from './store.mjs';
import { seedCharacters } from './seed.mjs';
import { discoverAccount } from './transport/snowluma.mjs';
import { OneBot } from './transport/onebot.mjs';
import { normalizeMessage, privatePokeText, isUsefulSummary } from './message/normalize.mjs';
import { parseCommand, runCommand } from './message/commands.mjs';
import { UserQueue } from './chat/queue.mjs';
import { appendMessage, trimHistory } from './chat/history.mjs';
import { buildMessages, buildProactiveMessages } from './chat/prompt.mjs';
import { splitReply } from './chat/text.mjs';
import { paceReply } from './chat/pacing.mjs';
import { createLLM } from './llm/index.mjs';
import { createVision, applyDescriptions } from './vision/index.mjs';
import { startScheduler } from './proactive/scheduler.mjs';
import { startQzone } from './qzone/publisher.mjs';
import { startWeb } from './web/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cfg = loadConfig();
const store = new Store(DB_PATH);

if (store.data.characters.length === 0) {
  for (const character of seedCharacters()) store.upsertCharacter(character);
  store.setActiveCharacter('reimu');
  store.saveNow();
}

const ctx = {
  cfg,
  store,
  queue: new UserQueue(),
  logs: [],
  bot: null,
  account: null,
  web: null,
  broadcast: () => {},
  promptApi: { buildMessages, buildProactiveMessages },
  log(line) {
    const text = String(line);
    const entry = { at: Date.now(), text };
    ctx.logs.push(entry);
    if (ctx.logs.length > 300) ctx.logs.shift();
    console.log(text);
    try {
      ctx.broadcast({ type: 'log', ...entry });
    } catch {
      /* 后台还没起来时忽略 */
    }
  },
  getBot: () => ctx.bot,
  llm: null,
  vision: null,
  applyConfig() {
    ctx.llm = createLLM(cfg);
    ctx.vision = createVision(cfg, { log: (line) => ctx.log(line) });
    const visionState = ctx.vision.enabled ? `开启（${cfg.vision.model}）` : '关闭';
    ctx.log(`[llm] 已切到 ${cfg.llm.provider} / ${cfg.llm.model}；视觉：${visionState}`);
  },
  async sendText(userId, text) {
    const bot = ctx.bot;
    if (!bot?.status.connected) throw new Error('SnowLuma 未连接，发不出去');
    for (const chunk of splitReply(text, Number(cfg.chat.maxReplyChars) || 300)) {
      await bot.sendPrivate(userId, chunk);
      await sleep(260);
    }
  },
  paceReply: (text, chatCfg, isStillWanted) => paceReply(text, chatCfg ?? cfg.chat, isStillWanted)
};

ctx.applyConfig();

function isAllowed(userId) {
  const id = String(userId);
  const owner = String(cfg.access.ownerQQ || '');
  const allow = (cfg.access.allowPrivate ?? []).map(String);
  if (owner && id === owner) return true;
  if (allow.includes(id)) return true;
  // 全都没配时先放行，免得第一次用就"为什么不理我"
  if (!owner && allow.length === 0) return true;
  return cfg.access.replyToUnknown === true;
}

function characterFor(session) {
  return store.character(session.characterId) ?? store.activeCharacter();
}

async function handleMessage(event) {
  if (event.message_type !== 'private') return;
  const userId = String(event.user_id ?? '');
  if (!userId || userId === String(event.self_id ?? '')) return;
  if (!isAllowed(userId)) {
    ctx.log(`[skip] ${userId} 不在白名单`);
    return;
  }

  const { text, images } = normalizeMessage(event);
  const session = store.session(userId);
  session.nickname = String(event.sender?.nickname ?? session.nickname ?? '');

  if (!text) {
    if (images.length) ctx.log(`[image] ${userId} 发来 ${images.length} 张图（视觉还没接，先忽略）`);
    return;
  }

  session.lastUserAt = Date.now();
  session.awaitingReply = false;
  store.save();

  // 新消息一到，正在生成的那条旧回复立刻作废（连发只回最后一句）
  ctx.queue.touch(userId);

  const command = parseCommand(text);
  if (command) {
    ctx.log(`[cmd] ${userId} ${text}`);
    await runCommand(command, {
      store,
      cfg,
      session,
      userId,
      queue: ctx.queue,
      getBot: ctx.getBot,
      isOwner: String(userId) === String(cfg.access.ownerQQ || ''),
      queueReset: (id) => ctx.queue.reset(id),
      reply: (replyText) => ctx.sendText(userId, replyText)
    }).catch((error) => ctx.log(`[cmd] 失败：${error.message}`));
    return;
  }

  if (!store.data.takeover) {
    ctx.log(`[观察] ${userId}: ${text.slice(0, 40)}（未接管，不回）`);
    return;
  }

  const character = characterFor(session);
  if (!character || character.enabled === false) {
    ctx.log('[skip] 没有可用角色');
    return;
  }

  // 视觉：把 [图片] 换成一句描述；有缓存就不花钱
  const content = await enrichImages(text, images);

  appendMessage(session, 'user', content);
  store.save();
  ctx.broadcast({ type: 'message', userId, role: 'user', text: content, at: Date.now() });

  await ctx.queue
    .run(userId, async (task) => {
      const history = trimHistory(session.history, cfg.chat);
      const messages = buildMessages(character, history, {
        peer: { nickname: session.nickname, userId },
        person: store.person(userId)
      });
      const started = Date.now();
      const reply = await ctx.llm.chat({
        messages,
        temperature: character.params?.temperature,
        maxTokens: character.params?.maxTokens,
        signal: task.signal
      });
      if (!task.isCurrent()) {
        ctx.log(`[drop] ${userId} 旧回复作废（有新消息或已重置）`);
        return;
      }

      // 打字节奏：模型算完了也先按住一会儿，中途被新消息打断就作废
      const paced = await paceReply(reply, cfg.chat, () => task.isCurrent());
      if (!paced.sent) {
        ctx.log(`[drop] ${userId} 等待期间来了新消息，这条不发了`);
        return;
      }

      appendMessage(session, 'assistant', reply);
      session.lastBotAt = Date.now();
      store.save();
      ctx.broadcast({ type: 'message', userId, role: 'assistant', text: reply, at: Date.now() });
      ctx.log(`[reply] ${userId} (模型 ${Date.now() - started - paced.waited}ms + 停顿 ${paced.waited}ms): ${reply.slice(0, 40)}`);
      await ctx.sendText(userId, reply);
    })
    .catch((error) => ctx.log(`[chat] 失败：${error.message}`));
}

function handlePoke(event) {
  const text = privatePokeText(event);
  if (!text) return;
  ctx.log(`[poke] ${event.user_id} 戳了一下`);
}

// 图片 → 一句描述。失败就保持原标签，绝不阻塞聊天。
//
// 有的 OneBot 实现只在消息段里给 file 不给 url，这时回头问网关要一次。
async function resolveImageUrl(image) {
  if (image?.url) return image.url;
  const bot = ctx.bot;
  if (!bot || !image?.file) return '';
  try {
    const data = await bot.call('get_image', { file: image.file });
    return String(data?.url ?? data?.file ?? '');
  } catch (error) {
    ctx.log(`[vision] 取图片地址失败：${error.message}`);
    return '';
  }
}

async function enrichImages(text, images) {
  if (!ctx.vision?.enabled || !images.length) return text;
  const picked = images.slice(0, ctx.vision.maxImages);
  const descriptions = new Array(images.length).fill(null);
  await Promise.all(
    picked.map((image, index) => {
      if (isUsefulSummary(image.summary)) return Promise.resolve(); // 摘要真有用才省这次调用
      return resolveImageUrl(image)
        .then((url) => (url ? ctx.vision.describe({ ...image, url }) : null))
        .then((description) => {
          if (description) descriptions[index] = description;
        });
    })
  );
  if (!descriptions.some(Boolean)) return text;
  ctx.log(`[vision] 识别了 ${descriptions.filter(Boolean).length} 张图`);
  return applyDescriptions(text, images, descriptions);
}

async function connect() {
  if (ctx.bot) return;
  try {
    const account = discoverAccount({ home: cfg.snowluma.home, uin: cfg.snowluma.uin });
    ctx.account = account;
    const bot = new OneBot({
      wsUrl: account.wsUrl,
      wsToken: account.wsToken,
      httpUrl: account.httpUrl,
      httpToken: account.httpToken,
      log: (line) => ctx.log(line)
    });
    bot.on('event', (event) => {
      if (event.post_type === 'message') handleMessage(event).catch((e) => ctx.log(`[handle] ${e.message}`));
      else if (event.post_type === 'notice') handlePoke(event);
    });
    bot.on('status', (status) => ctx.broadcast({ type: 'status', status }));
    ctx.bot = bot;
    bot.start();
    ctx.log(`[boot] 使用账号 ${account.uin}，WS ${account.wsUrl}`);
  } catch (error) {
    ctx.log(`[boot] ${error.message}  —— 30 秒后重试（后台照常可用）`);
    const timer = setTimeout(connect, 30000);
    timer.unref?.();
  }
}

const scheduler = startScheduler(ctx);
const qzone = startQzone(ctx);
ctx.qzone = qzone;

// 单实例：后台端口被占用，说明已经有一份在跑。两个实例会各自回一遍消息。
const portBusy = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.once('error', () => resolve(true));
  probe.once('listening', () => probe.close(() => resolve(false)));
  probe.listen(Number(cfg.web.port) || 3200, cfg.web.host || '127.0.0.1');
});
if (portBusy) {
  console.log(`[boot] 端口 ${cfg.web.port} 已被占用，已经有一份在跑了，这次不启动。`);
  process.exit(0);
}

const web = await startWeb(ctx);
ctx.web = web;

await connect();
scheduler.start();
qzone.start();

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
function shutdown() {
  ctx.log('[exit] 正在退出');
  scheduler.stop();
  qzone.stop();
  ctx.bot?.stop();
  web.close();
  store.close();
  setTimeout(() => process.exit(0), 200);
}

process.on('unhandledRejection', (error) => ctx.log(`[unhandled] ${error?.message ?? error}`));
