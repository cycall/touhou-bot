// OneBot v11 客户端：WebSocket 收事件，HTTP 调接口。
// 只用 Node 内置的 WebSocket / fetch（Node 22+），不装任何包。
import { EventEmitter } from 'node:events';

export class OneBot extends EventEmitter {
  constructor({ wsUrl, wsToken = '', httpUrl, httpToken = '', log = () => {} }) {
    super();
    this.wsUrl = wsUrl;
    this.wsToken = wsToken;
    this.httpUrl = String(httpUrl).replace(/\/+$/, '');
    this.httpToken = httpToken;
    this.log = log;
    this.ws = null;
    this.stopped = false;
    this.backoff = 1000;
    this.retryTimer = null;
    this.status = {
      connected: false,
      selfId: '',
      nickname: '',
      httpOk: false,
      lastEventAt: 0,
      lastError: ''
    };
  }

  start() {
    this.stopped = false;
    this.#connect();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try {
      this.ws?.close();
    } catch {
      /* ignore */
    }
    this.status.connected = false;
  }

  #connect() {
    if (this.stopped) return;
    const url = new URL(this.wsUrl);
    if (this.wsToken) url.searchParams.set('access_token', this.wsToken);
    // 连不上时会一直重试，日志一分钟最多一条，别把后台刷满
    const now = Date.now();
    if (!this.lastConnectLogAt || now - this.lastConnectLogAt > 60000) {
      this.lastConnectLogAt = now;
      this.log(`[ws] 连接 ${this.wsUrl}`);
    }

    let ws;
    try {
      ws = new WebSocket(url);
    } catch (error) {
      this.status.lastError = error.message;
      this.#scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.status.connected = true;
      this.status.lastError = '';
      this.backoff = 1000;
      this.log('[ws] 已连上');
      this.emit('status', this.status);
      this.#login();
    });

    ws.addEventListener('message', (event) => {
      let text = event.data;
      if (typeof text !== 'string') {
        try {
          text = Buffer.from(text).toString('utf8');
        } catch {
          return;
        }
      }
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        return;
      }
      this.status.lastEventAt = Date.now();
      // 正向 WS 下服务端只会推事件；带 echo 的是我们自己发的调用回包，忽略。
      if (payload && payload.post_type) this.emit('event', payload);
    });

    ws.addEventListener('close', () => {
      this.status.connected = false;
      this.emit('status', this.status);
      if (!this.stopped) this.log('[ws] 断开，等会儿重连');
      this.#scheduleRetry();
    });

    ws.addEventListener('error', (event) => {
      this.status.lastError = event?.message || 'websocket error';
      // 具体原因在 close 里统一处理，这里只记一句，避免刷屏
    });
  }

  #scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    const wait = this.backoff;
    this.backoff = Math.min(30000, Math.round(this.backoff * 1.8));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.#connect();
    }, wait);
  }

  async #login() {
    try {
      const data = await this.call('get_login_info', {});
      this.status.selfId = String(data?.user_id ?? '');
      this.status.nickname = String(data?.nickname ?? '');
      this.status.httpOk = true;
      this.emit('status', this.status);
      this.log(`[onebot] 登录账号 ${this.status.selfId}（${this.status.nickname}）`);
    } catch (error) {
      this.status.httpOk = false;
      this.status.lastError = `HTTP 接口不可用：${error.message}`;
      this.emit('status', this.status);
      this.log(`[onebot] ${this.status.lastError}`);
    }
  }

  async call(action, params = {}, { timeoutMs = 15000 } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (this.httpToken) headers.authorization = `Bearer ${this.httpToken}`;
    const response = await fetch(`${this.httpUrl}/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params ?? {}),
      signal: AbortSignal.timeout(timeoutMs)
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(`${action} HTTP ${response.status}`);
    if (!body || (body.retcode !== 0 && body.status !== 'ok')) {
      throw new Error(`${action} 失败：${body?.wording || body?.message || `retcode ${body?.retcode}`}`);
    }
    return body.data;
  }

  async sendPrivate(userId, text) {
    return this.call('send_private_msg', { user_id: Number(userId), message: String(text) });
  }

  async sendPrivateSegments(userId, segments) {
    return this.call('send_private_msg', { user_id: Number(userId), message: segments });
  }
}
