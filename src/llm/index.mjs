// 模型调用：默认 mock（不用 key 也能把整条链路跑通），填了 key 就是真 DeepSeek。
// 视觉模块以后接在这里，本文件不用改。

function pickText(body) {
  const choice = body?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('').trim();
  }
  return '';
}

export function createLLM(cfg) {
  const provider = cfg.llm?.provider ?? 'mock';

  if (provider === 'mock') {
    return {
      name: 'mock',
      async chat({ messages }) {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        const said = (lastUser?.content ?? '').replace(/\s+/g, ' ').slice(0, 40);
        await new Promise((r) => setTimeout(r, 120));
        return `（测试模式，还没接模型）你说的是「${said}」，我听见了。`;
      }
    };
  }

  if (provider !== 'openai') {
    throw new Error(`不认识的模型服务：${provider}（可选 mock / openai）`);
  }

  const baseUrl = String(cfg.llm.baseUrl ?? '').replace(/\/+$/, '');
  const apiKey = String(cfg.llm.apiKey ?? '');
  const model = String(cfg.llm.model ?? 'deepseek-chat');
  const timeoutMs = Number(cfg.llm.timeoutMs) || 60000;
  const retries = Math.max(0, Number(cfg.llm.retries) || 0);

  async function once({ messages, temperature, maxTokens, signal }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        temperature: temperature ?? cfg.llm.temperature ?? 1.1,
        max_tokens: maxTokens ?? cfg.llm.maxTokens ?? 900,
        stream: false
      }),
      signal: composed
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`模型接口 ${response.status}：${detail.slice(0, 200)}`);
    }
    const body = await response.json();
    const text = pickText(body);
    if (!text) throw new Error('模型返回了空内容');
    return text;
  }

  return {
    name: model,
    async chat(payload) {
      let lastError;
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
          return await once(payload);
        } catch (error) {
          lastError = error;
          if (error?.name === 'AbortError') throw error;
          if (attempt < retries) await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      }
      throw lastError;
    }
  };
}
