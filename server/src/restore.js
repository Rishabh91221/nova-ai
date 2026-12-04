#!/usr/bin/env node
/**
 * Restore a Nova backup.
 *
 *   npm run restore -- <backup-file> [--db <database-file>]
 *
 * Stop the server first. An encrypted backup (.db.enc) needs NOVA_ENCRYPTION_KEY.
 * The backup is verified with SQLite's integrity check before anything is replaced.
 * The previous database is kept beside it as <name>.before-restore-<time>, never deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from './config.js';
import { openEncryptedRaw } from './db.js';
import { createCipher, isEncrypted } from './security/cipher.js';

export class RestoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RestoreError';
  }
}

/**
 * Decrypt and verify a backup, then stage it beside the live database.
 * Nothing live is replaced here. The swap happens in applyStagedRestore, at startup,
 * when no process holds the database open.
 * @returns {{ staged: string }}
 */
export function stageRestore({ backupFile, dbFile, cipher = null, dbKey = null }) {
  if (!fs.existsSync(backupFile)) throw new RestoreError('Backup not found.');
  let data = fs.readFileSync(backupFile);
  if (isEncrypted(data)) {
    if (!cipher) throw new RestoreError('This backup is encrypted. Set NOVA_ENCRYPTION_KEY to the key it was made with.');
    try {
      data = cipher.decrypt(data);
    } catch {
      throw new RestoreError('The backup could not be decrypted. Check that NOVA_ENCRYPTION_KEY is the key it was made with.');
    }
  }

  const staged = `${dbFile}.restore-tmp`;
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  fs.writeFileSync(staged, data, { mode: 0o600 });

  // Verify before anything is replaced.
  try {
    // An encrypted database backup opens only with the key it was made with.
    const check = dbKey ? openEncryptedRaw(staged, dbKey) : new DatabaseSync(staged);
    try {
      const result = check.prepare('PRAGMA integrity_check').get();
      if (String(Object.values(result)[0]) !== 'ok') throw new RestoreError('The backup failed SQLite\'s integrity check.');
      const hasSchema = check.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversations'").get();
      if (!hasSchema) throw new RestoreError('The file is not a Nova database.');
    } finally {
      check.close();
    }
  } catch (err) {
    fs.rmSync(staged, { force: true });
    throw err instanceof RestoreError ? err : new RestoreError(`The backup could not be read: ${err.message}`);
  }
  return { staged };
}

/**
 * Swap a staged restore into place. Call only before the database is opened.
 * The previous database and its WAL files are kept together, never deleted.
 * @returns {{ restoredTo: string, keptPrevious: string|null } | null} null when nothing is staged
 */
export function applyStagedRestore(dbFile) {
  const staged = `${dbFile}.restore-tmp`;
  if (!fs.existsSync(staged)) return null;
  let keptPrevious = null;
  if (fs.existsSync(dbFile)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    keptPrevious = `${dbFile}.before-restore-${stamp}`;
    fs.renameSync(dbFile, keptPrevious);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(dbFile + suffix)) fs.renameSync(dbFile + suffix, keptPrevious + suffix);
    }
  }
  fs.renameSync(staged, dbFile);
  return { restoredTo: dbFile, keptPrevious };
}

/** Stage and apply in one step (command line, while the server is stopped). */
export function restoreBackup({ backupFile, dbFile, cipher = null, dbKey = null }) {
  stageRestore({ backupFile, dbFile, cipher, dbKey });
  return applyStagedRestore(dbFile);
}

/** Backups in the backup folder, newest first. Names only: nothing outside the folder is reachable. */
export function listBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir)
    .filter((n) => /^nova-[\w.-]+\.db(\.enc)?$/.test(n))
    .map((name) => {
      const st = fs.statSync(path.join(backupDir, name));
      return { name, bytes: st.size, encrypted: name.endsWith('.enc'), createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

// Command-line entry point.
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const backupFile = args.find((a) => !a.startsWith('--'));
  const dbIndex = args.indexOf('--db');
  const config = loadConfig();
  const dbFile = dbIndex !== -1 ? args[dbIndex + 1] : config.dbFile;
  if (!backupFile) {
    console.error('Usage: npm run restore -- <backup-file> [--db <database-file>]');
    process.exit(2);
  }
  try {
    const result = restoreBackup({ backupFile, dbFile, cipher: createCipher(config.encryptionKey), dbKey: config.dbKey });
    console.log(`Restored ${result.restoredTo}`);
    if (result.keptPrevious) console.log(`Previous database kept at ${result.keptPrevious}`);
  } catch (err) {
    console.error(`Restore failed: ${err.message}`);
    process.exit(1);
  }
}
