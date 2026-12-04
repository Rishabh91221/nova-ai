/**
 * OpenAI-compatible chat adapter (works with OpenAI and any compatible endpoint).
 * Uses fetch + Server-Sent Events. The API key is sent only server-side.
 */
import { GatewayError } from '../gateway.js';

/**
 * @param {{ id: string, baseUrl: string, apiKey: string, models: string[] }} cfg
 */
export function createOpenAIAdapter(cfg) {
  return {
    id: cfg.id,
    kind: 'cloud',
    models: cfg.models.map((id) => ({ id, capabilities: ['text', 'streaming'] })),

    async *stream(req, signal) {
      const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal,
        headers: {
          'content-type': 'application/json',
          ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          stream: true,
          stream_options: { include_usage: true },
          ...(req.parameters ?? {}),
        }),
      });
      if (!res.ok || !res.body) {
        throw new GatewayError('provider_error', `${cfg.id} returned HTTP ${res.status}`);
      }
      let usage = null;
      let finishReason = null;
      for await (const data of sseData(res.body)) {
        if (data === '[DONE]') break;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        if (chunk.usage) usage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
        const choice = chunk.choices?.[0];
        if (choice?.delta?.content) yield { type: 'delta', text: choice.delta.content };
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      }
      yield { type: 'done', usage, finishReason: finishReason ?? 'stop' };
    },
  };
}

/** Minimal SSE parser yielding each `data:` payload. */
export async function* sseData(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('data:')) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trim();
}
