/**
 * Deterministic offline adapter. Needs no network or API key, so the whole
 * workspace can be exercised end-to-end and tested. It is local by definition.
 */
export function createEchoAdapter() {
  return {
    id: 'echo',
    kind: 'local',
    models: [{ id: 'echo-1', capabilities: ['text', 'streaming'], contextLimit: 8192 }],

    async *stream(req, signal) {
      const last = [...req.messages].reverse().find((m) => m.role === 'user');
      const text = `Echo: ${last?.content ?? ''}`;
      for (const word of text.split(/(\s+)/)) {
        if (signal?.aborted) return;
        if (word) {
          yield { type: 'delta', text: word };
          await new Promise((r) => setTimeout(r, 15));
        }
      }
      yield { type: 'done', usage: { inputTokens: 0, outputTokens: 0 }, finishReason: 'stop' };
    },
  };
}
