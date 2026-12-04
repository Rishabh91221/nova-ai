/**
 * Model gateway: the single entry point for all inference.
 *
 * - Provider adapters implement the ProviderAdapter contract below.
 * - The registry lists models with capability metadata.
 * - Routing checks required capabilities and the locality mode BEFORE calling
 *   any provider, so unsupported requests fail with an actionable error.
 * - Responses are normalized and carry provider/model identity and locality,
 *   so the UI can disclose when data left the machine.
 *
 * ProviderAdapter contract:
 *   id: string
 *   kind: 'local' | 'cloud'
 *   models: Array<{ id: string, capabilities: string[], contextLimit?: number }>
 *   stream(request, signal): AsyncIterable<{ type: 'delta', text } | { type: 'done', usage?, finishReason? }>
 */

export class GatewayError extends Error {
  /** @param {string} code  @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
  }
}

export class ModelGateway {
  /** @param {ProviderAdapter[]} adapters */
  constructor(adapters = []) {
    /** @type {Map<string, any>} */
    this.adapters = new Map();
    for (const a of adapters) this.register(a);
  }

  register(adapter) {
    if (this.adapters.has(adapter.id)) {
      throw new Error(`Duplicate provider id: ${adapter.id}`);
    }
    this.adapters.set(adapter.id, adapter);
  }

  /** Remove a provider. Returns false if it was not registered. */
  unregister(id) {
    return this.adapters.delete(id);
  }

  /** Public registry view. Never includes credentials. */
  listModels() {
    const out = [];
    for (const a of this.adapters.values()) {
      for (const m of a.models) {
        out.push({
          id: m.id,
          provider: a.id,
          providerLabel: a.label ?? a.id,
          locality: a.kind === 'local' ? 'local' : 'cloud',
          capabilities: m.capabilities,
          contextLimit: m.contextLimit ?? null,
        });
      }
    }
    return out;
  }

  /**
   * Resolve a model for a request. Pure function of registry + request, so it is
   * unit-testable without network access.
   * @param {{ model?: string, mode?: 'auto'|'cloud'|'local', requires?: string[] }} req
   */
  route(req) {
    const mode = req.mode ?? 'auto';
    const requires = req.requires ?? ['text'];
    const candidates = this.listModels().filter((m) => {
      if (req.model && m.id !== req.model) return false;
      if (mode === 'local' && m.locality !== 'local') return false;
      if (mode === 'cloud' && m.locality !== 'cloud') return false;
      return true;
    });
    if (candidates.length === 0) {
      throw new GatewayError(
        'no_model',
        req.model
          ? `Model "${req.model}" is not available in mode "${mode}".`
          : `No model is available in mode "${mode}".`,
      );
    }
    // Prefer local when mode is auto and the user asked for no specific model.
    const ordered = mode === 'auto' && !req.model
      ? [...candidates].sort((a, b) => (a.locality === 'local' ? -1 : 1) - (b.locality === 'local' ? -1 : 1))
      : candidates;
    const chosen = ordered.find((m) => requires.every((c) => m.capabilities.includes(c)));
    if (!chosen) {
      throw new GatewayError(
        'capability_unsupported',
        `None of the candidate models support: ${requires.join(', ')}.`,
      );
    }
    return chosen;
  }

  /**
   * Stream a chat completion.
   * @param {{ model?: string, mode?: string, messages: Array<{role:string,content:string}>, parameters?: object }} req
   * @param {AbortSignal} [signal]
   * @returns {AsyncGenerator<{type:string, text?:string, model:string, provider:string, locality:string, usage?:object, finishReason?:string}>}
   */
  async *stream(req, signal) {
    const target = this.route(req);
    const adapter = this.adapters.get(target.provider);
    const meta = { model: target.id, provider: target.provider, locality: target.locality };
    const started = Date.now();
    let ok = false;
    try {
      yield { type: 'start', ...meta };
      for await (const ev of adapter.stream({ ...req, model: target.id }, signal)) {
        if (ev.type === 'done') {
          ok = true;
          yield { type: 'done', ...meta, usage: ev.usage ?? null, finishReason: ev.finishReason ?? 'stop', latencyMs: Date.now() - started };
        } else {
          yield { ...ev, ...meta };
        }
      }
      if (!ok) {
        // Adapter ended without an explicit done event; treat as complete.
        ok = true;
        yield { type: 'done', ...meta, usage: null, finishReason: 'stop', latencyMs: Date.now() - started };
      }
    } catch (err) {
      if (signal?.aborted) {
        yield { type: 'aborted', ...meta };
        return;
      }
      throw err instanceof GatewayError ? err : new GatewayError('provider_error', err.message);
    } finally {
      this.onUsage?.({ ...meta, ok, latencyMs: Date.now() - started, usage: null });
    }
  }
}
