// 后台 HTTP 服务：REST + SSE。零依赖，只用 node:http。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, saveConfig } from '../config.mjs';
import { normalizeCharacter } from '../store.mjs';
import { buildSystemPrompt } from '../chat/prompt.mjs';

// 人物档案的形状，前后端统一
export function normalizePerson(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    qq: String(src.qq ?? '').replace(/\D/g, ''),
    name: String(src.name ?? '').trim(),
    identity: String(src.identity ?? '').trim(),
    attitude: String(src.attitude ?? '').trim(),
    note: String(src.note ?? '').trim()
  };
}

const PUBLIC_DIR = path.join(ROOT, 'public');
const MASK = '••••••••';
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJSON(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function redactConfig(cfg) {
  return {
    web: { ...cfg.web },
    snowluma: { home: cfg.snowluma?.home ?? '', uin: cfg.snowluma?.uin ?? '' },
    llm: {
      provider: cfg.llm.provider,
      baseUrl: cfg.llm.baseUrl,
      model: cfg.llm.model,
      // 已保存的 Key 不回显：输入框留空，填了才覆盖
      apiKey: '',
      hasApiKey: Boolean(cfg.llm.apiKey),
      temperature: cfg.llm.temperature,
      maxTokens: cfg.llm.maxTokens,
      timeoutMs: cfg.llm.timeoutMs
    },
    chat: { ...cfg.chat },
    access: {
      ownerQQ: cfg.access.ownerQQ,
      allowPrivate: [...(cfg.access.allowPrivate ?? [])],
      replyToUnknown: cfg.access.replyToUnknown
    },
    proactive: { ...cfg.proactive },
    qzone: { ...cfg.qzone },
    vision: {
      provider: cfg.vision?.provider ?? 'none',
      baseUrl: cfg.vision?.baseUrl ?? '',
      model: cfg.vision?.model ?? '',
      apiKey: '',
      hasApiKey: Boolean(cfg.vision?.apiKey),
      maxImages: cfg.vision?.maxImages ?? 2,
      timeoutMs: cfg.vision?.timeoutMs ?? 15000,
      allowPrivate: cfg.vision?.allowPrivate === true
    }
  };
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store'
    });
    res.end(data);
  });
}

export function startWeb(ctx) {
  const { cfg, store } = ctx;
  const sseClients = new Set();

  ctx.broadcast = (payload) => {
    const line = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = `${req.method} ${url.pathname}`;
    try {
      if (url.pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive'
        });
        res.write(`data: ${JSON.stringify({ type: 'hello', at: Date.now() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (!url.pathname.startsWith('/api/')) {
        serveStatic(res, url.pathname);
        return;
      }

      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
      // 路径参数要解码：角色 id 允许中文（用名字生成），不解码会 404
      const parts = url.pathname
        .split('/')
        .filter(Boolean)
        .map((part) => {
          try {
            return decodeURIComponent(part);
          } catch {
            return part;
          }
        });
      const resource = parts[1] ?? '';
      const second = parts[2] ?? '';
      const third = parts[3] ?? '';
      const method = req.method;

      // --- 状态 ---
      if (resource === 'state' && method === 'GET') {
        const bot = ctx.getBot();
        return sendJSON(res, 200, {
          connected: Boolean(bot?.status.connected),
          httpOk: Boolean(bot?.status.httpOk),
          selfId: bot?.status.selfId ?? '',
          nickname: bot?.status.nickname ?? '',
          lastEventAt: bot?.status.lastEventAt ?? 0,
          lastError: bot?.status.lastError ?? '',
          account: ctx.account ? { uin: ctx.account.uin, wsUrl: ctx.account.wsUrl } : null,
          takeover: Boolean(store.data.takeover),
          activeCharacterId: store.activeCharacter()?.id ?? '',
          characterCount: store.data.characters.length,
          peopleCount: store.listPeople().length,
          sessionCount: store.listSessions().length,
          pending: ctx.queue.pending,
          provider: cfg.llm.provider,
          model: cfg.llm.model,
          visionEnabled: (cfg.vision?.provider ?? 'none') !== 'none',
          visionModel: cfg.vision?.model ?? '',
          proactiveEnabled: Boolean(cfg.proactive.enabled),
          logs: ctx.logs.slice(-60)
        });
      }

      // --- 角色 ---
      if (resource === 'characters' && method === 'GET' && !second) {
        return sendJSON(res, 200, {
          characters: store.data.characters,
          activeCharacterId: store.activeCharacter()?.id ?? ''
        });
      }

      if (resource === 'characters' && method === 'POST' && !second) {
        const draft = normalizeCharacter(body.character ?? body);
        if (store.character(draft.id) && !body.overwrite) {
          draft.id = `${draft.id}-${Date.now().toString(36).slice(-4)}`;
        }
        const saved = store.upsertCharacter(draft);
        ctx.broadcast({ type: 'characters' });
        return sendJSON(res, 200, { character: saved });
      }

      if (resource === 'characters' && ['PUT', 'PATCH'].includes(method) && second && !third) {
        const existing = store.character(second);
        if (!existing) return sendJSON(res, 404, { error: '角色不存在' });
        const saved = store.upsertCharacter({ ...existing, ...(body.character ?? body), id: second });
        ctx.broadcast({ type: 'characters' });
        return sendJSON(res, 200, { character: saved });
      }

      if (resource === 'characters' && method === 'DELETE' && second && !third) {
        store.removeCharacter(second);
        ctx.broadcast({ type: 'characters' });
        return sendJSON(res, 200, { ok: true });
      }

      if (resource === 'characters' && method === 'POST' && second && third === 'activate') {
        const ok = store.setActiveCharacter(second);
        ctx.broadcast({ type: 'characters' });
        return sendJSON(res, ok ? 200 : 404, ok ? { ok: true } : { error: '角色不存在' });
      }

      // --- 预览：把拼好的 system prompt 原样吐出来 ---
      if (resource === 'preview' && method === 'POST') {
        const character = normalizeCharacter(body.character ?? {});
        const person = body.person ? normalizePerson(body.person) : null;
        const system = buildSystemPrompt(character, {
          person,
          peer: {
            nickname: String(body.peerNickname ?? person?.name ?? ''),
            userId: String(body.peerUserId ?? person?.qq ?? '')
          }
        });
        return sendJSON(res, 200, { system, examples: character.examples });
      }

      // --- 人物档案：她把你（和你的朋友）当成谁 ---
      if (resource === 'people' && method === 'GET' && !second) {
        return sendJSON(res, 200, { people: store.listPeople() });
      }

      if (resource === 'people' && method === 'POST') {
        try {
          const person = store.upsertPerson(normalizePerson(body.person ?? body));
          ctx.broadcast({ type: 'people' });
          return sendJSON(res, 200, { person });
        } catch (error) {
          return sendJSON(res, 400, { error: error.message });
        }
      }

      if (resource === 'people' && ['PUT', 'PATCH'].includes(method) && second) {
        try {
          const person = store.upsertPerson({ ...normalizePerson(body.person ?? body), qq: second });
          ctx.broadcast({ type: 'people' });
          return sendJSON(res, 200, { person });
        } catch (error) {
          return sendJSON(res, 400, { error: error.message });
        }
      }

      if (resource === 'people' && method === 'DELETE' && second) {
        store.removePerson(second);
        ctx.broadcast({ type: 'people' });
        return sendJSON(res, 200, { ok: true });
      }

      // --- 试玩台：不经过 QQ，直接问一句 ---
      if (resource === 'playground' && method === 'POST') {
        const character = normalizeCharacter(body.character ?? {});
        if (!character.persona && !character.name) return sendJSON(res, 400, { error: '先写点人设' });
        const text = String(body.text ?? '').trim();
        if (!text) return sendJSON(res, 400, { error: '说点什么' });
        const person = body.person ? normalizePerson(body.person) : null;
        const messages = [
          {
            role: 'system',
            content: buildSystemPrompt(character, {
              person,
              peer: { nickname: person?.name ?? '', userId: person?.qq ?? '' }
            })
          }
        ];
        for (const example of character.examples) {
          messages.push({ role: 'user', content: example.user }, { role: 'assistant', content: example.assistant });
        }
        messages.push({ role: 'user', content: text });
        const started = Date.now();
        const reply = await ctx.llm.chat({
          messages,
          temperature: character.params.temperature,
          maxTokens: character.params.maxTokens
        });
        return sendJSON(res, 200, { reply, ms: Date.now() - started, system: messages[0].content });
      }

      // --- 会话 ---
      if (resource === 'sessions' && method === 'GET' && !second) {
        return sendJSON(res, 200, {
          sessions: store.listSessions().map((s) => ({
            userId: s.userId,
            nickname: s.nickname,
            messages: s.history.length,
            lastUserAt: s.lastUserAt,
            lastBotAt: s.lastBotAt,
            awaitingReply: Boolean(s.awaitingReply)
          }))
        });
      }

      if (resource === 'sessions' && method === 'GET' && second) {
        const session = store.peekSession(second);
        if (!session) return sendJSON(res, 404, { error: '没有这个会话' });
        return sendJSON(res, 200, { session });
      }

      if (resource === 'sessions' && method === 'DELETE' && second) {
        const session = store.peekSession(second);
        if (session) {
          session.history = [];
          session.awaitingReply = false;
          store.save();
        }
        return sendJSON(res, 200, { ok: true });
      }

      // --- 配置 ---
      if (resource === 'config' && method === 'GET') {
        return sendJSON(res, 200, { config: redactConfig(cfg) });
      }

      if (resource === 'config' && ['PUT', 'PATCH'].includes(method)) {
        const incoming = body.config ?? body;
        const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
        if (incoming.llm) {
          // 先记下旧 key：掩码原样传回来时不能把真 key 覆盖成圆点
          const oldKey = cfg.llm.apiKey;
          const { apiKey } = incoming.llm;
          Object.assign(cfg.llm, incoming.llm);
          const nextKey = typeof apiKey === 'string' ? apiKey.trim() : '';
          cfg.llm.apiKey = nextKey && nextKey !== MASK ? nextKey : oldKey;
          cfg.llm.temperature = num(cfg.llm.temperature, 1.1);
          cfg.llm.maxTokens = num(cfg.llm.maxTokens, 900);
          cfg.llm.timeoutMs = num(cfg.llm.timeoutMs, 60000);
        }
        if (incoming.access) {
          Object.assign(cfg.access, {
            ownerQQ: Number(incoming.access.ownerQQ) || 0,
            allowPrivate: Array.isArray(incoming.access.allowPrivate)
              ? incoming.access.allowPrivate.map((v) => String(v).trim()).filter(Boolean)
              : cfg.access.allowPrivate,
            replyToUnknown: incoming.access.replyToUnknown !== false
          });
        }
        if (incoming.chat) {
          Object.assign(cfg.chat, {
            maxRounds: num(incoming.chat.maxRounds, cfg.chat.maxRounds),
            maxChars: num(incoming.chat.maxChars, cfg.chat.maxChars),
            maxReplyChars: num(incoming.chat.maxReplyChars, cfg.chat.maxReplyChars),
            replyDelayMinMs: num(incoming.chat.replyDelayMinMs, cfg.chat.replyDelayMinMs),
            replyDelayMaxMs: num(incoming.chat.replyDelayMaxMs, cfg.chat.replyDelayMaxMs),
            replyMsPerChar: num(incoming.chat.replyMsPerChar, cfg.chat.replyMsPerChar),
            replyDelayCapMs: num(incoming.chat.replyDelayCapMs, cfg.chat.replyDelayCapMs)
          });
          if (cfg.chat.replyDelayMaxMs < cfg.chat.replyDelayMinMs) {
            cfg.chat.replyDelayMaxMs = cfg.chat.replyDelayMinMs;
          }
        }
        if (incoming.proactive) {
          Object.assign(cfg.proactive, {
            enabled: incoming.proactive.enabled === true,
            tickMs: num(incoming.proactive.tickMs, cfg.proactive.tickMs),
            probability: num(incoming.proactive.probability, cfg.proactive.probability)
          });
          if (incoming.proactive.poke) {
            const p = incoming.proactive.poke;
            cfg.proactive.poke = {
              ...cfg.proactive.poke,
              enabled: p.enabled === true,
              maxPerDay: num(p.maxPerDay, cfg.proactive.poke?.maxPerDay ?? 3),
              minGapMinutes: num(p.minGapMinutes, cfg.proactive.poke?.minGapMinutes ?? 120),
              minIdleMinutes: num(p.minIdleMinutes, cfg.proactive.poke?.minIdleMinutes ?? 90),
              probability: num(p.probability, cfg.proactive.poke?.probability ?? 0.5)
            };
          }
        }
        if (incoming.qzone) {
          const q = incoming.qzone;
          Object.assign(cfg.qzone, {
            enabled: q.enabled === true,
            perDay: num(q.perDay, cfg.qzone.perDay),
            windowStart: String(q.windowStart ?? cfg.qzone.windowStart),
            windowEnd: String(q.windowEnd ?? cfg.qzone.windowEnd),
            ugcRight: num(q.ugcRight, cfg.qzone.ugcRight),
            imageDir: String(q.imageDir ?? cfg.qzone.imageDir),
            probability: num(q.probability, cfg.qzone.probability)
          });
        }
        if (incoming.vision) {
          const oldKey = cfg.vision.apiKey;
          const { apiKey } = incoming.vision;
          Object.assign(cfg.vision, incoming.vision);
          const nextKey = typeof apiKey === 'string' ? apiKey.trim() : '';
          cfg.vision.apiKey = nextKey ? nextKey : oldKey;
          cfg.vision.maxImages = num(cfg.vision.maxImages, 2);
          cfg.vision.timeoutMs = num(cfg.vision.timeoutMs, 15000);
          cfg.vision.allowPrivate = incoming.vision.allowPrivate === true;
          if (!['none', 'openai'].includes(cfg.vision.provider)) cfg.vision.provider = 'none';
        }
        saveConfig(cfg);
        ctx.applyConfig?.();
        ctx.broadcast({ type: 'config' });
        return sendJSON(res, 200, { config: redactConfig(cfg) });
      }

      // --- 说说 ---
      if (resource === 'qzone' && method === 'GET') {
        return sendJSON(res, 200, {
          state: store.data.qzone,
          config: { ...cfg.qzone }
        });
      }

      if (resource === 'qzone' && method === 'POST' && second === 'publish') {
        try {
          const result = await ctx.qzone.publish({ force: true });
          return sendJSON(res, 200, result);
        } catch (error) {
          return sendJSON(res, 500, { error: error.message });
        }
      }

      // --- 接管开关 ---
      if (resource === 'takeover' && method === 'POST') {
        store.data.takeover = Boolean(body.active);
        store.save();
        ctx.log(`[takeover] ${store.data.takeover ? '已接管，会回消息' : '已放开，只观察'}`);
        ctx.broadcast({ type: 'takeover', active: store.data.takeover });
        return sendJSON(res, 200, { takeover: store.data.takeover });
      }

      return sendJSON(res, 404, { error: `没有这个接口：${route}` });
    } catch (error) {
      ctx.log(`[web] ${route} 出错：${error.message}`);
      sendJSON(res, 500, { error: error.message });
    }
  });

  // SSE 心跳，防止代理断开
  const ping = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': ping\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  ping.unref?.();

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(cfg.web.port) || 3200, cfg.web.host || '127.0.0.1', () => {
      ctx.log(`[web] 后台已启动 http://${cfg.web.host || '127.0.0.1'}:${cfg.web.port || 3200}`);
      resolve({
        server,
        close: () => {
          clearInterval(ping);
          for (const res of sseClients) {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
          server.close();
        }
      });
    });
  });
}
