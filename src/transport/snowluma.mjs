// SnowLuma 账号发现：只读 C:\SnowLuma\config\onebot_<QQ>.json，不改任何文件。
//
// 关键事实（从 qq-bridge 那边验证过的）：
//   - OneBot HTTP 与 WebSocket 是两套 token、两个端口（默认 3000 / 3001）
//   - 配置按 QQ 号分文件，换号后 token 会变，所以不能硬编码
import fs from 'node:fs';
import path from 'node:path';

export function listAccounts(home) {
  const dir = path.join(home, 'config');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^onebot_\d+\.json$/i.test(n));
  } catch {
    return [];
  }
  const out = [];
  for (const file of names) {
    try {
      const raw = fs.readFileSync(path.join(dir, file), 'utf8').replace(/^\uFEFF/, '');
      const json = JSON.parse(raw);
      const nets = json.networks ?? {};
      const http = Array.isArray(nets.httpServers) ? nets.httpServers[0] : null;
      const ws = Array.isArray(nets.wsServers) ? nets.wsServers[0] : null;
      out.push({
        uin: file.match(/_(\d+)\.json$/)[1],
        http: http
          ? { host: http.host || '127.0.0.1', port: Number(http.port) || 3000, token: String(http.accessToken ?? '') }
          : null,
        ws: ws
          ? { host: ws.host || '127.0.0.1', port: Number(ws.port) || 3001, token: String(ws.accessToken ?? '') }
          : null
      });
    } catch {
      // 单个文件坏了不影响其它账号
    }
  }
  return out.sort((a, b) => a.uin.localeCompare(b.uin));
}

export function discoverAccount({ home, uin = '' } = {}) {
  const accounts = listAccounts(home);
  if (accounts.length === 0) {
    throw new Error(`在 ${path.join(home, 'config')} 下没找到 onebot_*.json —— SnowLuma 没启动，或没开 OneBot 服务。`);
  }
  const account = uin ? accounts.find((a) => a.uin === String(uin)) : accounts[0];
  if (!account) {
    throw new Error(`没找到 QQ ${uin} 的 OneBot 配置，现有账号：${accounts.map((a) => a.uin).join('、')}`);
  }
  if (!account.ws) {
    throw new Error(`账号 ${account.uin} 没有开启 WebSocket 服务（wsServers 为空），请在 SnowLuma 里打开。`);
  }
  return {
    uin: account.uin,
    wsUrl: `ws://${account.ws.host}:${account.ws.port}`,
    wsToken: account.ws.token,
    httpUrl: account.http ? `http://${account.http.host}:${account.http.port}` : 'http://127.0.0.1:3000',
    httpToken: account.http?.token ?? ''
  };
}
