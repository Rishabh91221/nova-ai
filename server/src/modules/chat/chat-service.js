/**
 * Chat orchestration: persists the user turn, streams the model reply through
 * the gateway, and saves partial output if the reply is stopped or fails.
 *
 * A turn can also be an edit (replace a user message and re-run from it) or a
 * regeneration (re-run the reply to a user message). Both remove the messages
 * from the anchor onward first; branching is a separate, non-destructive copy.
 */
import { randomUUID } from 'node:crypto';

export const MAX_CONTENT_CHARS = 32_000;
const HISTORY_CHAR_BUDGET = 24_000; // simple context budget; retrieval comes later

export class ChatService {
  /**
   * @param {{ repo: import('../conversations/repository.js').ConversationRepository, gateway: import('../../gateway/gateway.js').ModelGateway }} deps
   */
  constructor({ repo, gateway, context = null }) {
    this.repo = repo;
    this.gateway = gateway;
    /** @type {{ build(text: string, userId: string): Promise<{ messages: object[], sources: object[] }> } | null} */
    this.context = context;
    /** @type {Map<string, AbortController>} active streams by id */
    this.active = new Map();
    /** @type {Map<string, string>} owner of each active stream, so only they can stop it */
    this.owners = new Map();
    /** @type {Set<string>} conversations with a reply in progress (one at a time per conversation) */
    this.busyConversations = new Set();
  }

  /** True while a reply is being written in this conversation. */
  isBusy(conversationId) {
    return this.busyConversations.has(conversationId);
  }

  /**
   * Run one chat turn. Emits events via `onEvent` and resolves when finished.
   * @param {{
   *   conversationId: string,
   *   content?: string,
   *   model?: string,
   *   mode?: string,
   *   action?: 'edit' | 'regenerate',
   *   messageId?: string,
   * }} input
   *   - no action: a new user message is sent.
   *   - action 'edit': messageId is a user message; it is replaced by `content`, and
   *     every later message is removed before the turn runs.
   *   - action 'regenerate': messageId is an assistant reply; it and everything after
   *     it are removed, and the user message before it is answered again.
   * @param {(ev: object) => void} onEvent
   * @param {string} userId the signed-in owner; other users' conversations are not found
   * @returns {Promise<{ streamId: string, assistantMessageId: string, status: string }>}
   */
  async run(input, onEvent, userId) {
    const conv = this.repo.get(input.conversationId, userId);
    if (!conv) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    if (this.busyConversations.has(conv.id)) {
      throw Object.assign(new Error('A reply is still being written in this conversation. Stop it or wait for it to finish.'), { status: 409 });
    }

    const mode = input.mode ?? conv.mode ?? 'auto';
    const model = input.model ?? conv.model ?? undefined;

    // Validate everything before anything is removed or written.
    let content;
    let anchorId = null; // first message removed by an edit or regeneration
    let retitle = false; // an edited opening message that the title was derived from
    if (input.action === 'edit') {
      const all = this.repo.messages(conv.id);
      const target = all.find((m) => m.id === input.messageId);
      if (!target || target.role !== 'user') throw Object.assign(new Error('Message not found'), { status: 404 });
      content = this.validateContent(input.content);
      anchorId = target.id;
      const opening = all.find((m) => m.role === 'user');
      retitle = opening?.id === target.id && conv.title === deriveTitle(target.content);
    } else if (input.action === 'regenerate') {
      const msgs = this.repo.messages(conv.id);
      const idx = msgs.findIndex((m) => m.id === input.messageId);
      if (idx === -1 || msgs[idx].role !== 'assistant') throw Object.assign(new Error('Reply not found'), { status: 404 });
      const prior = msgs.slice(0, idx).reverse().find((m) => m.role === 'user');
      if (!prior) throw Object.assign(new Error('There is no message to answer again.'), { status: 400 });
      content = prior.content;
      anchorId = prior.id;
    } else {
      content = this.validateContent(input.content);
    }

    this.busyConversations.add(conv.id);
    try {
      if (anchorId) this.repo.truncateFrom(conv.id, anchorId);

      // History is captured BEFORE the new turn is appended.
      const history = this.buildHistory(conv.id);
      const ctx = this.context ? await this.context.build(content, userId) : { messages: [], sources: [] };
      const userMsg = this.repo.addMessage({ conversationId: conv.id, role: 'user', content });
      if (conv.title === 'New conversation' || retitle) {
        this.repo.update(conv.id, { title: deriveTitle(content) });
      }
      const assistantMsg = this.repo.addMessage({
        conversationId: conv.id,
        role: 'assistant',
        content: '',
        status: 'streaming',
      });

      const streamId = randomUUID();
      const controller = new AbortController();
      this.active.set(streamId, controller);
      this.owners.set(streamId, userId);
      onEvent({
        type: 'meta',
        streamId,
        userMessageId: userMsg.id,
        assistantMessageId: assistantMsg.id,
        sources: ctx.sources,
      });

      const startedAt = Date.now();
      let text = '';
      let finalStatus = 'complete';
      let meta = { model: null, provider: null };
      let usage = null;
      let error = null;

      try {
        const messages = [...ctx.messages, ...history, { role: 'user', content }];
        for await (const ev of this.gateway.stream({ model, mode, messages }, controller.signal)) {
          if (ev.type === 'start') {
            meta = { model: ev.model, provider: ev.provider };
            onEvent({ ...ev, streamId });
          } else if (ev.type === 'delta') {
            text += ev.text;
            onEvent({ type: 'delta', streamId, text: ev.text });
          } else if (ev.type === 'done') {
            usage = ev.usage;
            onEvent({ ...ev, streamId });
          } else if (ev.type === 'aborted') {
            finalStatus = 'stopped';
          }
        }
        if (controller.signal.aborted) finalStatus = 'stopped';
      } catch (err) {
        finalStatus = 'error';
        error = err.message;
        onEvent({ type: 'error', streamId, code: err.code ?? 'internal', message: err.message });
      } finally {
        this.active.delete(streamId);
        this.owners.delete(streamId);
        this.repo.finishMessage(assistantMsg.id, {
          content: text,
          status: finalStatus,
          model: meta.model,
          provider: meta.provider,
          usage,
          error,
          sources: ctx.sources,
        });
        if (meta.provider) {
          this.repo.recordUsage({
            provider: meta.provider,
            model: meta.model,
            usage,
            latencyMs: Date.now() - startedAt,
            ok: finalStatus === 'complete',
          });
        }
      }

      onEvent({ type: 'end', streamId, status: finalStatus, assistantMessageId: assistantMsg.id });
      return { streamId, assistantMessageId: assistantMsg.id, status: finalStatus };
    } finally {
      this.busyConversations.delete(conv.id);
    }
  }

  /** Abort an in-flight stream. Returns false if it is not active. */
  stop(streamId, userId) {
    const c = this.active.get(streamId);
    if (!c || this.owners.get(streamId) !== userId) return false;
    c.abort();
    return true;
  }

  /** Trimmed, non-empty, within the size limit. Throws a client error otherwise. */
  validateContent(raw) {
    const content = String(raw ?? '').trim();
    if (!content) throw Object.assign(new Error('Message is empty'), { status: 400 });
    if (content.length > MAX_CONTENT_CHARS) {
      throw Object.assign(new Error(`Message exceeds ${MAX_CONTENT_CHARS} characters`), { status: 413 });
    }
    return content;
  }

  /** Completed turns only, newest-biased within the character budget. */
  buildHistory(conversationId) {
    const msgs = this.repo
      .messages(conversationId)
      .filter((m) => m.status === 'complete' && m.content);
    const picked = [];
    let used = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (used + m.content.length > HISTORY_CHAR_BUDGET) break;
      used += m.content.length;
      picked.unshift({ role: m.role, content: m.content });
    }
    return picked;
  }
}

export function deriveTitle(text) {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}
