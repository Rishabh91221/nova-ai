/**
 * Conversation and message persistence. All SQL for these domains lives here,
 * so other modules talk to it through this typed interface instead of reaching
 * into tables directly.
 */
import { randomUUID } from 'node:crypto';
import { ftsRun } from '../knowledge/fts.js';

const now = () => new Date().toISOString();

/** Parse the JSON `sources` column into an array (or null). */
function mapMessage(row) {
  if (!row) return null;
  return { ...row, sources: row.sources ? JSON.parse(row.sources) : null };
}

export class ConversationRepository {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  create({ userId, title = 'New conversation', mode = 'auto', model = null } = {}) {
    const id = randomUUID();
    const t = now();
    this.db
      .prepare(`INSERT INTO conversations (id, user_id, title, model, mode, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, userId, title, model, mode, t, t);
    return this.get(id, userId);
  }

  /** A conversation the user owns, or null. Other users' conversations are invisible. */
  get(id, userId) {
    return this.db.prepare('SELECT * FROM conversations WHERE id = ? AND user_id = ?').get(id, userId) ?? null;
  }

  /** Unscoped read for internal use after the caller has already checked ownership. */
  byId(id) {
    return this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) ?? null;
  }

  list({ userId, includeArchived = false, limit = 100, offset = 0 }) {
    const archived = includeArchived ? '' : 'AND archived = 0';
    return this.db
      .prepare(`SELECT * FROM conversations WHERE user_id = ? ${archived}
                ORDER BY pinned DESC, updated_at DESC LIMIT ? OFFSET ?`)
      .all(userId, limit, offset);
  }

  /**
   * Find conversations by title (substring) or by message content (FTS5 with
   * prefix-free AND matching). Results are ranked by recency.
   */
  search(query, userId, limit = 50) {
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const ids = ftsRun(
      this.db,
      'SELECT DISTINCT conversation_id AS id FROM messages_fts WHERE messages_fts MATCH ? LIMIT ?',
      query,
      500,
    ).map((r) => r.id);
    const idList = ids.length ? ids.map(() => '?').join(',') : "''";
    return this.db
      .prepare(`SELECT * FROM conversations
                WHERE user_id = ? AND (title LIKE ? ESCAPE '\\' OR id IN (${idList}))
                ORDER BY updated_at DESC LIMIT ?`)
      .all(userId, like, ...ids, limit);
  }

  update(id, fields) {
    const allowed = { title: 'title', pinned: 'pinned', archived: 'archived', model: 'model', mode: 'mode' };
    const sets = [];
    const values = [];
    for (const [key, col] of Object.entries(allowed)) {
      if (key in fields) {
        sets.push(`${col} = ?`);
        values.push(typeof fields[key] === 'boolean' ? (fields[key] ? 1 : 0) : fields[key]);
      }
    }
    if (sets.length === 0) return this.byId(id);
    sets.push('updated_at = ?');
    values.push(now(), id);
    this.db.prepare(`UPDATE conversations SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.byId(id);
  }

  touch(id) {
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now(), id);
  }

  delete(id, userId) {
    if (!this.get(id, userId)) return false;
    this.db.prepare('DELETE FROM messages_fts WHERE conversation_id = ?').run(id);
    return this.db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }

  addMessage({ conversationId, role, content = '', status = 'complete', model = null, provider = null }) {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO messages (id, conversation_id, role, content, status, model, provider, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, conversationId, role, content, status, model, provider, now());
    this.indexMessage(id, conversationId, content);
    this.touch(conversationId);
    return this.getMessage(id);
  }

  getMessage(id) {
    return mapMessage(this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id));
  }

  finishMessage(id, { content, status, model, provider, usage, error = null, sources = null }) {
    this.db
      .prepare(`UPDATE messages SET content = ?, status = ?, model = COALESCE(?, model),
                provider = COALESCE(?, provider), input_tokens = ?, output_tokens = ?, error = ?,
                sources = ?
                WHERE id = ?`)
      .run(
        content,
        status,
        model ?? null,
        provider ?? null,
        usage?.inputTokens ?? null,
        usage?.outputTokens ?? null,
        error,
        sources && sources.length ? JSON.stringify(sources) : null,
        id,
      );
    const msg = this.getMessage(id);
    this.indexMessage(id, msg.conversation_id, content);
    return msg;
  }

  /** Keep the message FTS index in step with message text. */
  indexMessage(id, conversationId, content) {
    this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(id);
    if (content && content.trim()) {
      this.db
        .prepare('INSERT INTO messages_fts (content, message_id, conversation_id) VALUES (?, ?, ?)')
        .run(content, id, conversationId);
    }
  }

  messages(conversationId) {
    return this.db
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid')
      .all(conversationId)
      .map(mapMessage);
  }

  /**
   * Remove a message and every message after it in the conversation, including
   * their search-index rows. Returns how many messages were removed.
   */
  truncateFrom(conversationId, messageId) {
    const msgs = this.messages(conversationId);
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx === -1) return 0;
    for (const m of msgs.slice(idx)) {
      this.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(m.id);
      this.db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
    }
    this.touch(conversationId);
    return msgs.length - idx;
  }

  /**
   * Copy a conversation up to and including one message into a new conversation
   * owned by the same user. The original is left untouched. Returns null if the
   * source or the message is not found for this user.
   */
  branch({ sourceId, messageId, userId }) {
    const src = this.get(sourceId, userId);
    if (!src) return null;
    const msgs = this.messages(sourceId);
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    const created = this.create({
      userId,
      title: `Branch of ${src.title}`.slice(0, 200),
      mode: src.mode,
      model: src.model,
    });
    for (const m of msgs.slice(0, idx + 1)) {
      const copy = this.addMessage({
        conversationId: created.id,
        role: m.role,
        content: m.content,
        status: m.status,
        model: m.model,
        provider: m.provider,
      });
      this.finishMessage(copy.id, {
        content: m.content,
        status: m.status,
        model: m.model,
        provider: m.provider,
        usage: { inputTokens: m.input_tokens, outputTokens: m.output_tokens },
        error: m.error,
        sources: m.sources,
      });
    }
    return this.get(created.id, userId);
  }

  /**
   * Usage totals per provider and model, busiest first. Usage events are not tied to
   * an account, so this is for administrators only (the route enforces that).
   */
  usageSummary() {
    return this.db
      .prepare(`SELECT provider, model,
                  COUNT(*) AS calls,
                  SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS succeeded,
                  SUM(CASE WHEN ok = 1 THEN 0 ELSE 1 END) AS failed,
                  COALESCE(SUM(input_tokens), 0) AS input_tokens,
                  COALESCE(SUM(output_tokens), 0) AS output_tokens,
                  CAST(AVG(latency_ms) AS INTEGER) AS avg_latency_ms
                FROM usage_events
                GROUP BY provider, model
                ORDER BY calls DESC, provider, model`)
      .all();
  }

  recordUsage({ provider, model, usage, latencyMs, ok }) {
    this.db
      .prepare(`INSERT INTO usage_events (provider, model, input_tokens, output_tokens, latency_ms, ok, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(provider, model, usage?.inputTokens ?? null, usage?.outputTokens ?? null, latencyMs ?? null, ok ? 1 : 0, now());
  }
}
