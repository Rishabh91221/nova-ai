/**
 * Side-by-side comparison: the same prompt goes to two or three models at once.
 * Nothing is saved to a conversation. Each run is recorded in usage like any other call,
 * and a failing model reports its own error without hiding the others.
 */
import { MAX_CONTENT_CHARS } from '../chat/chat-service.js';
import { costOf } from '../usage/pricing.js';

export const MIN_COMPARE_MODELS = 2;
export const MAX_COMPARE_MODELS = 3;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * @param {{ gateway: any, repo: any, prices: Record<string, object>, currency: string }} deps
 * @param {{ prompt?: string, models?: string[], mode?: string }} input
 * @param {AbortSignal} [signal]
 */
export async function compareModels({ gateway, repo, prices, currency }, input, signal) {
  const question = String(input.prompt ?? '').trim();
  if (!question) throw bad('Write a prompt to compare.');
  if (question.length > MAX_CONTENT_CHARS) throw bad(`The prompt exceeds ${MAX_CONTENT_CHARS} characters.`, 413);

  const models = Array.isArray(input.models) ? input.models.map(String) : [];
  if (models.length < MIN_COMPARE_MODELS || models.length > MAX_COMPARE_MODELS) {
    throw bad(`Choose between ${MIN_COMPARE_MODELS} and ${MAX_COMPARE_MODELS} models.`);
  }
  if (new Set(models).size !== models.length) throw bad('Choose each model once.');
  const known = new Set(gateway.listModels().map((m) => m.id));
  for (const m of models) {
    if (!known.has(m)) throw bad(`Unknown model "${m}".`);
  }
  const mode = ['auto', 'cloud', 'local'].includes(input.mode) ? input.mode : 'auto';

  return Promise.all(models.map((model) => runOne(model)));

  async function runOne(model) {
    const started = Date.now();
    let reply = '';
    let meta = { provider: null, locality: null, model: null };
    let usage = null;
    let status = 'complete';
    let error = null;
    try {
      const messages = [{ role: 'user', content: question }];
      for await (const ev of gateway.stream({ model, mode, messages }, signal)) {
        if (ev.type === 'start') meta = { provider: ev.provider, locality: ev.locality, model: ev.model };
        else if (ev.type === 'delta') reply += ev.text;
        else if (ev.type === 'done') usage = ev.usage ?? null;
        else if (ev.type === 'aborted') status = 'stopped';
      }
    } catch (err) {
      status = 'error';
      error = err.message;
    }
    const latencyMs = Date.now() - started;
    if (meta.provider) {
      repo.recordUsage({ provider: meta.provider, model, usage, latencyMs, ok: status === 'complete' });
    }
    return {
      model,
      provider: meta.provider,
      locality: meta.locality,
      status,
      text: reply,
      error,
      latencyMs,
      usage: usage ? { inputTokens: usage.inputTokens ?? null, outputTokens: usage.outputTokens ?? null } : null,
      cost: costOf(prices, model, usage?.inputTokens, usage?.outputTokens),
      currency,
    };
  }
}
