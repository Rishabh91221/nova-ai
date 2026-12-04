/**
 * Ollama adapter for local open-weight models (POST /api/chat, NDJSON stream).
 * If the Ollama server is not running, the adapter reports a clear error.
 */
import { GatewayError } from '../gateway.js';

/**
 * @param {{ id: string, baseUrl: string, models: string[] }} cfg
 */
export function createOllamaAdapter(cfg) {
  return {
    id: cfg.id,
    kind: 'local',
    models: cfg.models.map((id) => ({ id, capabilities: ['text', 'streaming'] })),

    async *stream(req, signal) {
      let res;
      try {
        res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/api/chat`, {
          method: 'POST',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: req.model,
            messages: req.messages,
            stream: true,
            options: req.parameters ?? {},
          }),
        });
      } catch (err) {
        if (signal?.aborted) return;
        throw new GatewayError('provider_unreachable', `Ollama is not reachable at ${cfg.baseUrl}.`);
      }
      if (!res.ok || !res.body) {
        throw new GatewayError('provider_error', `ollama returned HTTP ${res.status}`);
      }
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const obj = JSON.parse(line);
          if (obj.message?.content) yield { type: 'delta', text: obj.message.content };
          if (obj.done) {
            yield {
              type: 'done',
              usage: { inputTokens: obj.prompt_eval_count ?? null, outputTokens: obj.eval_count ?? null },
              finishReason: obj.done_reason ?? 'stop',
            };
            return;
          }
        }
      }
    },
  };
}
