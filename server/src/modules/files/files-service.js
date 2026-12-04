/**
 * File ingestion service: store the original immutably (by content hash), extract
 * text, chunk it, and index the chunks for full-text retrieval.
 *
 * Processing runs asynchronously after upload. Clients poll the file's status.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { toRetrievalQuery } from '../knowledge/fts.js';
import { dot, fromBlob, toBlob } from '../knowledge/embeddings.js';
import os from 'node:os';
import { adapterFor, chunkPages, CHUNKER_VERSION, extract, ExtractError } from './extract.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const NAME_MAX = 255;

export class FilesService {
  /**
   * @param {{ db: import('node:sqlite').DatabaseSync, storageDir: string }} deps
   */
  constructor({ db, storageDir, cipher = null, embedder = null }) {
    this.db = db;
    this.storageDir = storageDir;
    /** @type {import('../../security/cipher.js').Cipher | null} */
    this.cipher = cipher;
    /** @type {{ id: string, dim: number|null, minScore: number, embed(texts: string[]): Promise<Float32Array[]> } | null} */
    this.embedder = embedder;
    /** @type {Set<Promise<void>>} */
    this.jobs = new Set();
  }

  /**
   * Accept an upload. Identical content is stored once.
   * @param {{ name: string, buffer: Buffer, sourceUrl?: string|null, userId: string }} input
   * @returns {{ file: object, created: boolean }}
   */
  upload({ name, buffer, sourceUrl = null, userId }) {
    if (!userId) throw new Error('upload requires an owner');
    if (buffer.length === 0) throw Object.assign(new Error('The file is empty.'), { status: 400 });
    if (buffer.length > MAX_FILE_BYTES) {
      throw Object.assign(new Error(`Files may be at most ${MAX_FILE_BYTES / 1024 / 1024} MB.`), { status: 413 });
    }
    const cleanName = sanitizeName(name);
    const ext = (path.extname(cleanName).slice(1) || '').toLowerCase();
    const sha256 = createHash('sha256').update(buffer).digest('hex');

    const existing = this.getBySha(sha256, userId);
    if (existing) {
      // Re-queue a failure so that installing a missing tool and re-uploading works.
      if (existing.status === 'failed') this.schedule(existing.id);
      return { file: this.get(existing.id, userId), created: false };
    }

    // Originals are stored per owner, so deleting one user's file never touches another's.
    const ownerDir = path.join(this.storageDir, userId);
    fs.mkdirSync(ownerDir, { recursive: true });
    const storagePath = path.join(ownerDir, `${sha256}${ext ? '.' + ext : ''}`);
    const stored = this.cipher ? this.cipher.encrypt(buffer) : buffer;
    // Same hash means same bytes, so overwriting an identical leftover file is safe.
    fs.writeFileSync(storagePath, stored);

    const id = randomUUID();
    const t = new Date().toISOString();
    const supported = adapterFor(ext) !== null;
    this.db
      .prepare(`INSERT INTO files (id, user_id, name, ext, mime, size, sha256, storage_path, status, error, source_url, encrypted, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        userId,
        cleanName,
        ext,
        null,
        buffer.length,
        sha256,
        storagePath,
        supported ? 'pending' : 'unsupported',
        supported ? null : `.${ext || 'unknown'} files are not supported yet.`,
        sourceUrl,
        this.cipher ? 1 : 0,
        t,
        t,
      );
    if (supported) this.schedule(id);
    return { file: this.get(id, userId), created: true };
  }

  /** Run extraction + indexing in the background. */
  schedule(id) {
    const job = this.process(id)
      .catch(() => {}) // failures are recorded on the file row, never thrown to callers
      .finally(() => this.jobs.delete(job));
    this.jobs.add(job);
    return job;
  }

  /**
   * Re-read ready files that were indexed by an older chunker. Originals are kept, so this
   * needs no upload. Returns how many files were queued.
   */
  reindexStale() {
    const rows = this.db
      .prepare("SELECT id FROM files WHERE status = 'ready' AND chunker < ?")
      .all(CHUNKER_VERSION);
    for (const row of rows) this.schedule(row.id);
    return rows.length;
  }

  /** Resolves once all queued extraction jobs have finished (used by tests and shutdown). */
  async whenIdle() {
    while (this.jobs.size) await Promise.all([...this.jobs]);
  }

  async process(id) {
    const file = this.getRow(id);
    if (!file) return;
    this.setStatus(id, 'processing', null);
    let workDir = null;
    try {
      let source = file.storage_path;
      if (file.encrypted) {
        // Extraction tools need a real path, so decrypt into a private temp directory
        // for the duration of extraction only.
        if (!this.cipher) throw new ExtractError('failed', 'This file is encrypted, but no encryption key is configured.');
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-read-'));
        source = path.join(workDir, `source.${file.ext}`);
        fs.writeFileSync(source, this.cipher.decrypt(fs.readFileSync(file.storage_path)), { mode: 0o600 });
      }
      const { extractor, pages } = await extract(source, file.ext);
      const chunks = chunkPages(pages);
      const insertChunk = this.db.prepare('INSERT INTO chunks (id, file_id, ordinal, locator, text) VALUES (?, ?, ?, ?, ?)');
      const insertFts = this.db.prepare('INSERT INTO chunks_fts (text, chunk_id, file_id) VALUES (?, ?, ?)');
      this.db.exec('BEGIN');
      try {
        this.db.prepare('DELETE FROM chunks_fts WHERE file_id = ?').run(id);
        this.db.prepare('DELETE FROM chunks WHERE file_id = ?').run(id);
        chunks.forEach((c, i) => {
          const chunkId = randomUUID();
          insertChunk.run(chunkId, id, i, c.locator, c.text);
          insertFts.run(searchableText(c.text), chunkId, id);
        });
        this.db
          .prepare('UPDATE files SET status = ?, extractor = ?, chunk_count = ?, chunker = ?, error = NULL, updated_at = ? WHERE id = ?')
          .run('ready', extractor, chunks.length, CHUNKER_VERSION, new Date().toISOString(), id);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
      // The file is searchable by keyword now. Vectors are a second, best-effort index.
      await this.embedFileChunks(id).catch((err) => console.warn(`Semantic index skipped for ${id}: ${err.message}`));
    } catch (err) {
      const status = err instanceof ExtractError && err.code === 'unsupported' ? 'unsupported' : 'failed';
      this.setStatus(id, status, err.message);
    } finally {
      if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  setStatus(id, status, error) {
    this.db
      .prepare('UPDATE files SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error, new Date().toISOString(), id);
  }

  list(userId) {
    return this.db.prepare('SELECT * FROM files WHERE user_id = ? ORDER BY created_at DESC').all(userId).map(publicFile);
  }

  /** The file if the user owns it, otherwise null. */
  get(id, userId) {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, userId);
    return row ? publicFile(row) : null;
  }

  /** Unscoped lookup for internal jobs (extraction) that already hold the id. */
  getRow(id) {
    return this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) ?? null;
  }

  getBySha(sha, userId) {
    return this.db.prepare('SELECT * FROM files WHERE sha256 = ? AND user_id = ?').get(sha, userId) ?? null;
  }

  /** Remove a file, its chunks and index rows, and its stored original. */
  delete(id, userId) {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ? AND user_id = ?').get(id, userId);
    if (!row) return false;
    this.db.prepare('DELETE FROM chunks_fts WHERE file_id = ?').run(id);
    this.db.prepare('DELETE FROM files WHERE id = ?').run(id); // cascades to chunks
    fs.rmSync(row.storage_path, { force: true });
    return true;
  }

  /** Compute and store vectors for a file's chunks that lack them for the current embedder. */
  async embedFileChunks(fileId) {
    if (!this.embedder) return 0;
    const rows = this.db
      .prepare(`SELECT c.id, c.text FROM chunks c
                WHERE c.file_id = ? AND NOT EXISTS (
                  SELECT 1 FROM chunk_embeddings e WHERE e.chunk_id = c.id AND e.model = ?)`)
      .all(fileId, this.embedder.id);
    if (rows.length === 0) return 0;
    const vectors = await this.embedder.embed(rows.map((r) => r.text));
    const insert = this.db.prepare('INSERT INTO chunk_embeddings (chunk_id, model, dim, vector) VALUES (?, ?, ?, ?)');
    this.db.exec('BEGIN');
    try {
      rows.forEach((r, i) => insert.run(r.id, this.embedder.id, vectors[i].length, toBlob(vectors[i])));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return rows.length;
  }

  /** Index every ready chunk that has no vector yet (e.g. after switching embedding model). */
  async backfillEmbeddings() {
    const ids = this.db.prepare("SELECT DISTINCT file_id AS id FROM chunks").all().map((r) => r.id);
    let n = 0;
    for (const id of ids) n += await this.embedFileChunks(id);
    return n;
  }

  /** Keyword ranking: every meaningful word may match, BM25 orders the results. */
  keywordSearch(text, limit, userId) {
    const match = toRetrievalQuery(text);
    if (!match) return [];
    return this.db
      .prepare(`SELECT c.id AS chunkId, c.file_id AS fileId, f.name AS name, c.locator AS locator, c.text AS text
                FROM chunks_fts
                JOIN chunks c ON c.id = chunks_fts.chunk_id
                JOIN files f ON f.id = c.file_id
                WHERE chunks_fts MATCH ? AND f.status = 'ready' AND f.user_id = ?
                ORDER BY chunks_fts.rank
                LIMIT ?`)
      .all(match, userId, limit);
  }

  /** Meaning-based ranking by cosine similarity, dropping matches below the embedder's threshold. */
  async semanticSearch(text, limit, userId) {
    if (!this.embedder || !text.trim()) return [];
    const [q] = await this.embedder.embed([text]);
    const rows = this.db
      .prepare(`SELECT e.vector AS vector, c.id AS chunkId, c.file_id AS fileId, f.name AS name, c.locator AS locator, c.text AS text
                FROM chunk_embeddings e
                JOIN chunks c ON c.id = e.chunk_id
                JOIN files f ON f.id = c.file_id
                WHERE e.model = ? AND f.status = 'ready' AND f.user_id = ?`)
      .all(this.embedder.id, userId);
    return rows
      .map((r) => ({ ...r, score: dot(q, fromBlob(r.vector)) }))
      .filter((r) => r.score >= this.embedder.minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ vector, score, ...hit }) => hit);
  }

  /**
   * Hybrid retrieval: keyword and semantic rankings merged with reciprocal rank fusion.
   * A chunk found by either method is a candidate; one found by both ranks higher.
   * @returns {Promise<Array<{chunkId:string, fileId:string, name:string, locator:string, text:string}>>}
   */
  async searchChunks(text, limit = 5, userId) {
    if (!userId) throw new Error('searchChunks requires an owner');
    const CANDIDATES = 20;
    const K = 60;
    const [keyword, semantic] = await Promise.all([
      Promise.resolve(this.keywordSearch(text, CANDIDATES, userId)),
      this.semanticSearch(text, CANDIDATES, userId),
    ]);
    const fused = new Map();
    for (const list of [keyword, semantic]) {
      list.forEach((hit, rank) => {
        const cur = fused.get(hit.chunkId) ?? { hit, score: 0 };
        cur.score += 1 / (K + rank + 1);
        fused.set(hit.chunkId, cur);
      });
    }
    return [...fused.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ hit }) => hit);
  }
}

function publicFile(row) {
  return {
    id: row.id,
    name: row.name,
    ext: row.ext,
    size: row.size,
    status: row.status,
    extractor: row.extractor,
    error: row.error,
    chunkCount: row.chunk_count,
    sourceUrl: row.source_url ?? null,
    encrypted: Boolean(row.encrypted),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Text as it is indexed for search. Identifiers such as `parseTideTable` or `max_retries`
 * are split into words, so that "tide" finds them, while the stored text stays unchanged.
 */
export function searchableText(text) {
  const split = text
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/_+/g, ' ');
  return split === text ? text : `${text}\n${split}`;
}

/** Keep only the base name, strip control characters, and bound the length. */
export function sanitizeName(name) {
  const base = String(name ?? 'upload').split(/[\\/]/).pop() ?? 'upload';
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (clean || 'upload').slice(0, NAME_MAX);
}
