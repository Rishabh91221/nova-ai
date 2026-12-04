/**
 * Relational storage (SQLite via node:sqlite).
 * Schema covers the blueprint's Phase 1 domains: conversations and messages.
 * Versioned, forward-only migrations keep the schema evolvable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);

const MIGRATIONS = [
  {
    version: 1,
    up: `
      CREATE TABLE conversations (
        id          TEXT PRIMARY KEY,
        title       TEXT NOT NULL,
        model       TEXT,
        mode        TEXT NOT NULL DEFAULT 'auto',
        pinned      INTEGER NOT NULL DEFAULT 0,
        archived    INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX idx_conversations_updated ON conversations(updated_at DESC);

      CREATE TABLE messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('system','user','assistant')),
        content         TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('complete','streaming','stopped','error')),
        model           TEXT,
        provider        TEXT,
        input_tokens    INTEGER,
        output_tokens   INTEGER,
        error           TEXT,
        created_at      TEXT NOT NULL
      );
      CREATE INDEX idx_messages_conversation ON messages(conversation_id, created_at);
    `,
  },
  {
    version: 2,
    up: `
      CREATE TABLE usage_events (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        provider      TEXT NOT NULL,
        model         TEXT NOT NULL,
        input_tokens  INTEGER,
        output_tokens INTEGER,
        latency_ms    INTEGER,
        ok            INTEGER NOT NULL,
        created_at    TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    up: `
      -- Full-text search over messages (FTS5, maintained by the repository).
      CREATE VIRTUAL TABLE messages_fts USING fts5(
        content, message_id UNINDEXED, conversation_id UNINDEXED, tokenize='unicode61');

      -- Sources cited by an assistant reply (JSON array of chunk references).
      ALTER TABLE messages ADD COLUMN sources TEXT;

      -- Uploaded files: original bytes stay immutable on disk, keyed by hash.
      CREATE TABLE files (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        ext           TEXT NOT NULL,
        mime          TEXT,
        size          INTEGER NOT NULL,
        sha256        TEXT NOT NULL UNIQUE,
        storage_path  TEXT NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('pending','processing','ready','failed','unsupported')),
        extractor     TEXT,
        error         TEXT,
        chunk_count   INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );

      CREATE TABLE chunks (
        id        TEXT PRIMARY KEY,
        file_id   TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        ordinal   INTEGER NOT NULL,
        locator   TEXT NOT NULL,
        text      TEXT NOT NULL
      );
      CREATE INDEX idx_chunks_file ON chunks(file_id, ordinal);
      CREATE VIRTUAL TABLE chunks_fts USING fts5(
        text, chunk_id UNINDEXED, file_id UNINDEXED, tokenize='unicode61');

      -- User-controlled memories. Visible, editable and deletable by the user.
      CREATE TABLE memories (
        id          TEXT PRIMARY KEY,
        content     TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    up: `
      -- Research and workspace provenance for files.
      ALTER TABLE files ADD COLUMN source_url TEXT;
      -- 1 when the stored original is encrypted at rest.
      ALTER TABLE files ADD COLUMN encrypted INTEGER NOT NULL DEFAULT 0;

      -- Vector retrieval: one embedding per chunk and model.
      CREATE TABLE chunk_embeddings (
        chunk_id  TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
        model     TEXT NOT NULL,
        dim       INTEGER NOT NULL,
        vector    BLOB NOT NULL,
        PRIMARY KEY (chunk_id, model)
      );

      -- Agent runs: goal, state for resuming after approval, and an audit trail of steps.
      CREATE TABLE agent_runs (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT,
        goal            TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('running','awaiting_approval','completed','failed','cancelled')),
        state_json      TEXT NOT NULL,
        steps_json      TEXT NOT NULL DEFAULT '[]',
        final           TEXT,
        error           TEXT,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      -- Local code repositories that are indexed from inside the workspace root.
      CREATE TABLE code_repos (
        id          TEXT PRIMARY KEY,
        path        TEXT NOT NULL UNIQUE,
        created_at  TEXT NOT NULL
      );
    `,
  },
  {
    version: 5,
    // Table rebuilds below drop `files`, which other tables reference. Foreign-key
    // enforcement must be off while that happens, or the drop would cascade into chunks.
    foreignKeys: false,
    up: `
      CREATE TABLE users (
        id            TEXT PRIMARY KEY,
        username      TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role          TEXT NOT NULL CHECK (role IN ('admin','user')),
        created_at    TEXT NOT NULL
      );
      CREATE TABLE sessions (
        token_hash  TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at  TEXT NOT NULL,
        expires_at  TEXT NOT NULL
      );
      CREATE INDEX idx_sessions_user ON sessions(user_id);

      -- Ownership. NULL means the row predates accounts; the first account claims it.
      ALTER TABLE conversations ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE memories ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
      ALTER TABLE agent_runs ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
      CREATE INDEX idx_conversations_user ON conversations(user_id, updated_at DESC);

      -- Files were unique by content across the whole database. Uniqueness is now per owner,
      -- so one user's upload cannot reveal, or attach to, another user's record.
      CREATE TABLE files_v5 (
        id            TEXT PRIMARY KEY,
        user_id       TEXT REFERENCES users(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        ext           TEXT NOT NULL,
        mime          TEXT,
        size          INTEGER NOT NULL,
        sha256        TEXT NOT NULL,
        storage_path  TEXT NOT NULL,
        status        TEXT NOT NULL CHECK (status IN ('pending','processing','ready','failed','unsupported')),
        extractor     TEXT,
        error         TEXT,
        chunk_count   INTEGER NOT NULL DEFAULT 0,
        source_url    TEXT,
        encrypted     INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        UNIQUE (user_id, sha256)
      );
      INSERT INTO files_v5 (id, name, ext, mime, size, sha256, storage_path, status, extractor, error,
                            chunk_count, source_url, encrypted, created_at, updated_at)
        SELECT id, name, ext, mime, size, sha256, storage_path, status, extractor, error,
               chunk_count, source_url, encrypted, created_at, updated_at FROM files;
      DROP TABLE files;
      ALTER TABLE files_v5 RENAME TO files;
      CREATE INDEX idx_files_user ON files(user_id, created_at DESC);

      -- Code repositories: the same folder may be registered once per owner.
      CREATE TABLE code_repos_v5 (
        id          TEXT PRIMARY KEY,
        user_id     TEXT REFERENCES users(id) ON DELETE CASCADE,
        path        TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE (user_id, path)
      );
      INSERT INTO code_repos_v5 (id, path, created_at) SELECT id, path, created_at FROM code_repos;
      DROP TABLE code_repos;
      ALTER TABLE code_repos_v5 RENAME TO code_repos;
    `,
  },
  {
    version: 6,
    up: `
      -- Chunker version: 1 = no overlap between chunks, 2 = overlapping chunks. Files below 2 are re-read.
      ALTER TABLE files ADD COLUMN chunker INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 7,
    up: `
      -- Model providers added from the workspace (OpenAI-compatible endpoints). Keys are encrypted
      -- with NOVA_ENCRYPTION_KEY and never returned; key_hint keeps only the last four characters.
      CREATE TABLE providers (
        id           TEXT PRIMARY KEY,
        name         TEXT NOT NULL,
        base_url     TEXT NOT NULL,
        key_hint     TEXT,
        key_enc      BLOB,
        models_json  TEXT NOT NULL,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
    `,
  },
];

/** Validates a database key: 64 hexadecimal characters (256 bits). */
export function assertDbKey(key) {
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('NOVA_DB_KEY must be 64 hexadecimal characters (generate one with: npm run db-key).');
  }
}

/**
 * Open a SQLCipher-encrypted database file. The driver is optional (npm install); without it,
 * an encrypted database cannot be opened and the error says so.
 * Returns a handle with the same prepare/exec/close surface as the plain driver.
 * @param {string} file
 * @param {string} key 64 hex characters
 */
export function openEncryptedRaw(file, key) {
  assertDbKey(key);
  if (file === ':memory:') throw new Error('An encrypted database needs a file, not :memory:.');
  let Driver;
  try {
    Driver = require('better-sqlite3-multiple-ciphers');
  } catch {
    throw new Error('NOVA_DB_KEY is set, but the encrypted-database driver is not installed. Run npm install.');
  }
  const db = new Driver(file);
  db.pragma(`key = "x'${key}'"`);
  try {
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get();
  } catch {
    db.close();
    throw new Error('The database could not be opened. NOVA_DB_KEY does not match this database.');
  }
  return db;
}

/**
 * @param {string} file path or ':memory:'
 * @param {{ key?: string|null }} [options] set key to open an encrypted (SQLCipher) database
 * @returns {DatabaseSync}
 */
export function openDatabase(file, { key = null } = {}) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = key ? openEncryptedRaw(file, key) : new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  migrate(db);
  recoverInterruptedReplies(db);
  return db;
}

/**
 * A reply still marked 'streaming' at startup was interrupted by a crash or
 * restart, since no live stream exists yet. Mark it so it never looks in progress.
 */
function recoverInterruptedReplies(db) {
  db.prepare(`UPDATE messages SET status = 'error',
              error = 'Interrupted before completion (application restarted).'
              WHERE status = 'streaming'`).run();
}

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const applied = new Set(
    db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version),
  );
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const fk = m.foreignKeys !== false;
    if (!fk) db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(m.up);
      if (!fk) {
        const bad = db.prepare('PRAGMA foreign_key_check').all();
        if (bad.length) throw new Error(`Migration ${m.version} left ${bad.length} broken references.`);
      }
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(m.version, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    } finally {
      if (!fk) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}
