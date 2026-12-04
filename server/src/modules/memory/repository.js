/**
 * User-controlled memories. Nothing is remembered unless the user adds it, and
 * every memory can be listed, edited, and deleted from the workspace.
 */
import { randomUUID } from 'node:crypto';

export const MAX_MEMORY_CHARS = 500;

export class MemoryRepository {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db) {
    this.db = db;
  }

  list(userId) {
    return this.db.prepare('SELECT * FROM memories WHERE user_id = ? ORDER BY created_at').all(userId);
  }

  add(content, userId) {
    const text = String(content ?? '').replace(/\s+/g, ' ').trim();
    if (!text) throw Object.assign(new Error('Memory is empty.'), { status: 400 });
    if (text.length > MAX_MEMORY_CHARS) {
      throw Object.assign(new Error(`Memories are limited to ${MAX_MEMORY_CHARS} characters.`), { status: 413 });
    }
    const id = randomUUID();
    const t = new Date().toISOString();
    this.db
      .prepare('INSERT INTO memories (id, user_id, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, userId, text, t, t);
    return this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  }

  delete(id, userId) {
    return this.db.prepare('DELETE FROM memories WHERE id = ? AND user_id = ?').run(id, userId).changes > 0;
  }
}
