// 端到端自测：起一个假的 OneBot（HTTP + WebSocket），把 bot 当子进程拉起来，
// 用真事件走一遍"指令 → 聊天 → 发出去"，证明整条链路通，不依赖 SnowLuma。
//
// 跑法：node --test test/integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const WS_PORT = 3901;
const HTTP_PORT = 3900;
const WEB_PORT = 3299;
const SELF_ID = 999;
const USER_ID = 12345;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

// 客户端发来的帧一定是掩码的，这里只需要解出文本帧
function decodeFrames(buffer, onText) {
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let cursor = offset + 2;
    if (length === 126) {
      if (buffer.length < cursor + 2) return buffer.length;
      length = buffer.readUInt16BE(cursor);
      cursor += 2;
    } else if (length === 127) {
      if (buffer.length < cursor + 8) return buffer.length;
      length = Number(buffer.readBigUInt64BE(cursor));
      cursor += 8;
    }
    const maskLength = masked ? 4 : 0;
    if (buffer.length < cursor + maskLength + length) return buffer.length;
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null;
    cursor += maskLength;
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length));
    if (mask) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    if (opcode === 1) onText(payload.toString('utf8'));
    offset = cursor + length;
  }
  return offset;
}

async function startFakeOneBot() {
  const sent = [];
  const wsClients = new Set();

  const handler = async (req, res) => {
    // 一张 1x1 的 PNG，给视觉链路下载用
    if (req.url.startsWith('/img.png')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          'base64'
        )
      );
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.endsWith('/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '一只白猫站在窗台上' } }] }));
      return;
    }
    const respond = (data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    };
    if (req.url.endsWith('/get_login_info')) {
      return respond({ user_id: SELF_ID, nickname: '测试号' });
    }
    if (req.url.endsWith('/send_private_msg')) {
      const payload = JSON.parse(body || '{}');
      sent.push({ user_id: String(payload.user_id), message: payload.message });
      return respond({ message_id: sent.length });
    }
    return respond({});
  };

  // 两个端口：3900 走 HTTP 接口，3901 走 WebSocket（和 OneBot 的真实布局一致）
  const httpServer = http.createServer(handler);
  const wsServer = http.createServer(handler);

  wsServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    wsClients.add(socket);
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const consumed = decodeFrames(buffered, () => {});
      if (consumed > 0) buffered = buffered.subarray(consumed);
    });
    socket.on('close', () => wsClients.delete(socket));
    socket.on('error', () => wsClients.delete(socket));
  });

  await new Promise((resolve) => httpServer.listen(HTTP_PORT, '127.0.0.1', resolve));
  await new Promise((resolve) => wsServer.listen(WS_PORT, '127.0.0.1', resolve));

  return {
    sent,
    get connected() {
      return wsClients.size;
    },
    push(event) {
      const frame = encodeFrame(JSON.stringify({ self_id: SELF_ID, ...event }));
      for (const socket of wsClients) socket.write(frame);
      return wsClients.size;
    },
    async close() {
      for (const socket of wsClients) socket.destroy();
      await new Promise((resolve) => httpServer.close(resolve));
      await new Promise((resolve) => wsServer.close(resolve));
    }
  };
}

function writeTestConfig(dir) {
  const config = {
    web: { host: '127.0.0.1', port: WEB_PORT },
    snowluma: { home: path.join(dir, 'snowluma'), uin: '' },
    llm: { provider: 'mock', baseUrl: '', apiKey: '', model: 'mock', temperature: 1, maxTokens: 100, timeoutMs: 5000, retries: 0 },
    chat: { maxRounds: 15, maxChars: 24000, maxReplyChars: 300 },
    access: { ownerQQ: USER_ID, allowPrivate: [], replyToUnknown: false },
    proactive: { enabled: false, tickMs: 300000, probability: 0 },
    vision: {
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${HTTP_PORT}/v1`,
      apiKey: 'test-key',
      model: 'test-vlm',
      maxImages: 2,
      maxBytes: 1048576,
      timeoutMs: 5000,
      allowPrivate: true
    }
  };
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(config, null, 2));

  // 假的 SnowLuma 账号文件：指向假 OneBot 的两个端口
  const accountDir = path.join(dir, 'snowluma', 'config');
  fs.mkdirSync(accountDir, { recursive: true });
  fs.writeFileSync(
    path.join(accountDir, 'onebot_999.json'),
    JSON.stringify({
      networks: {
        httpServers: [{ host: '127.0.0.1', port: HTTP_PORT, accessToken: 'http-token' }],
        wsServers: [{ host: '127.0.0.1', port: WS_PORT, accessToken: 'ws-token' }]
      }
    })
  );
  return file;
}

async function waitFor(check, { timeoutMs = 15000, intervalMs = 150, label = '条件' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(intervalMs);
  }
  throw new Error(`等不到：${label}`);
}

test('端到端：连上 → 处理指令 → 处理聊天 → 发出消息', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'touhou-it-'));
  const configFile = writeTestConfig(dir);
  const fake = await startFakeOneBot();

  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'index.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      TOUHOU_CONFIG: configFile,
      TOUHOU_DB: path.join(dir, 'db.json')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));

  t.after(async () => {
    child.kill('SIGTERM');
    await sleep(300);
    child.kill('SIGKILL');
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1. bot 自动发现账号并连上假 WS
  await waitFor(() => fake.connected > 0, { label: 'bot 连上 WebSocket' });

  // 2. 观察模式下不该回消息
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '在吗' } }]
  });
  await sleep(800);
  assert.equal(fake.sent.length, 0, '观察模式不该有回复');

  // 3. 指令：!takeover on（主人）
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '!takeover on' } }]
  });
  await waitFor(() => fake.sent.length >= 1, { label: '指令回复' });
  assert.match(fake.sent[0].message, /接管/);

  // 4. !help
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '!help' } }]
  });
  await waitFor(() => fake.sent.length >= 2, { label: '!help 回复' });
  assert.match(fake.sent[1].message, /!role/);

  // 5. 普通聊天：走 mock 模型，回一句
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '今天好累' } }]
  });
  await waitFor(() => fake.sent.length >= 3, { label: '聊天回复' });
  assert.match(fake.sent[2].message, /测试模式|听见/);

  // 6. 历史写进去了，且能从后台读到
  const state = await fetch(`http://127.0.0.1:${WEB_PORT}/api/sessions/${USER_ID}`).then((r) => r.json());
  assert.equal(state.session.history.length, 2, '一问一答两条历史');
  assert.equal(state.session.history[0].role, 'user');
  assert.equal(state.session.history[1].role, 'assistant');

  // 7. 非白名单的人说话不该回
  const before = fake.sent.length;
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: 55555,
    sender: { nickname: '陌生人' },
    message: [{ type: 'text', data: { text: '你好' } }]
  });
  await sleep(700);
  assert.equal(fake.sent.length, before, '陌生人不在白名单，不该回');

  // 8. !role 列出带编号的角色，!1 直接切
  const last = () => fake.sent.at(-1)?.message ?? '';
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '!role' } }]
  });
  await waitFor(() => fake.sent.length >= before + 1, { label: '!role 列表' });
  assert.match(last(), /1\. 博丽灵梦/);
  assert.match(last(), /!1/);

  const beforeSwitch = fake.sent.length;
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [{ type: 'text', data: { text: '!1' } }]
  });
  await waitFor(() => fake.sent.length >= beforeSwitch + 1, { label: '!1 切换' });
  assert.match(last(), /现在是博丽灵梦/);

  // 9. 人物档案：建一条，然后预览里能看到"她把你当成谁"
  const mine = await fetch(`http://127.0.0.1:${WEB_PORT}/api/people`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ person: { qq: USER_ID, name: '小明', identity: '她默许的老朋友', attitude: '耐心一点' } })
  }).then((r) => r.json());
  assert.equal(mine.person.qq, String(USER_ID));
  const peopleList = await fetch(`http://127.0.0.1:${WEB_PORT}/api/people`).then((r) => r.json());
  assert.equal(peopleList.people.length, 1);

  const active = await fetch(`http://127.0.0.1:${WEB_PORT}/api/characters`).then((r) => r.json());
  const previewWithPerson = await fetch(`http://127.0.0.1:${WEB_PORT}/api/preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ character: active.characters[0], person: mine.person })
  }).then((r) => r.json());
  assert.match(previewWithPerson.system, /称呼：小明/);
  assert.match(previewWithPerson.system, /他是：她默许的老朋友/);

  // 10. 视觉：图片会被描述成一句话再进历史，原标签换掉
  const beforeImage = fake.sent.length;
  fake.push({
    post_type: 'message',
    message_type: 'private',
    user_id: USER_ID,
    sender: { nickname: '小明' },
    message: [
      { type: 'text', data: { text: '看这个' } },
      // summary 故意填成 QQ 那种废话「图片」：不能因此跳过视觉
      { type: 'image', data: { file: 'a.png', url: `http://127.0.0.1:${HTTP_PORT}/img.png`, summary: '图片' } }
    ]
  });
  await waitFor(
    async () => {
      const r = await fetch(`http://127.0.0.1:${WEB_PORT}/api/sessions/${USER_ID}`).then((x) => x.json());
      return r.session.history.some((m) => m.content.includes('一只白猫站在窗台上'));
    },
    { label: '图片被识别并写进历史' }
  );
  const afterImage = await fetch(`http://127.0.0.1:${WEB_PORT}/api/sessions/${USER_ID}`).then((r) => r.json());
  const imageTurn = afterImage.session.history.find((m) => m.content.includes('一只白猫'));
  assert.equal(imageTurn.role, 'user');
  assert.match(imageTurn.content, /^看这个\[图片：一只白猫站在窗台上\]$/);
  await waitFor(() => fake.sent.length > beforeImage, { label: '识别后仍然回话' });

  // 11. 连发三条，只回一条（旧的两条在打字停顿期间被作废）
  const beforeBurst = fake.sent.length;
  for (const text of ['在吗', '我跟你说个事', '算了没事']) {
    fake.push({
      post_type: 'message',
      message_type: 'private',
      user_id: USER_ID,
      sender: { nickname: '小明' },
      message: [{ type: 'text', data: { text } }]
    });
    await sleep(120);
  }
  await waitFor(() => fake.sent.length > beforeBurst, { label: '连发后的回复' });
  await sleep(2600);
  assert.equal(fake.sent.length, beforeBurst + 1, '连发三条只该回一条');

  assert.ok(output.includes('[boot]'), '启动日志正常');
});
