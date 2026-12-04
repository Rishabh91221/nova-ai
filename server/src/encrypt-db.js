#!/usr/bin/env node
/**
 * Convert an existing plaintext Nova database into a SQLCipher-encrypted one.
 *
 *   NOVA_DB_KEY=<64 hex> npm run encrypt-db -- [--db <database-file>]
 *
 * Stop the server first. The original is copied to <name>.plaintext-<time>; delete that copy once
 * you have checked the encrypted database, because it is unencrypted. Nothing else is deleted.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { assertDbKey, openEncryptedRaw } from './db.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * Encrypt a plaintext database in place with SQLCipher's rekey. The schema, indexes and full-text
 * tables are preserved exactly. The original is copied aside first and restored if verification fails.
 * @param {{ dbFile: string, key: string }} opts
 * @returns {{ encryptedTo: string, keptPlaintext: string, tables: Record<string, number> }}
 */
export function encryptDatabase({ dbFile, key }) {
  assertDbKey(key);
  if (!fs.existsSync(dbFile)) throw new Error(`Database not found: ${dbFile}`);
  const Driver = require('better-sqlite3-multiple-ciphers');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const keptPlaintext = `${dbFile}.plaintext-${stamp}`;

  // Fold the WAL into the main file, then keep an untouched copy of it.
  const prep = new Driver(dbFile);
  try {
    prep.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    prep.close();
  }
  if (fs.existsSync(dbFile + '-wal') && fs.statSync(dbFile + '-wal').size > 0) {
    throw new Error('The database still has pending writes. Stop Nova and try again.');
  }
  fs.copyFileSync(dbFile, keptPlaintext);

  const db = new Driver(dbFile);
  try {
    db.pragma(`rekey = "x'${key}'"`);
  } catch (err) {
    db.close();
    fs.copyFileSync(keptPlaintext, dbFile);
    throw new Error(`Encryption failed; the original database is unchanged (${err.message}).`);
  }
  db.close();

  // Verify the encrypted file before reporting success.
  let tables;
  try {
    const check = openEncryptedRaw(dbFile, key);
    try {
      if (String(Object.values(check.prepare('PRAGMA integrity_check').get())[0]) !== 'ok') {
        throw new Error('integrity check failed');
      }
      tables = {};
      for (const t of ['users', 'conversations', 'messages', 'files', 'memories']) {
        tables[t] = check.prepare(`SELECT count(*) AS n FROM ${t}`).get().n;
      }
    } finally {
      check.close();
    }
  } catch (err) {
    fs.copyFileSync(keptPlaintext, dbFile);
    throw new Error(`Verification failed (${err.message}); the original database has been restored.`);
  }
  return { encryptedTo: dbFile, keptPlaintext, tables };
}

// Command-line entry point.
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const dbIndex = args.indexOf('--db');
  const config = loadConfig();
  const dbFile = dbIndex !== -1 ? args[dbIndex + 1] : config.dbFile;
  if (!config.dbKey) {
    console.error('Set NOVA_DB_KEY to a 64-character hex key first (npm run db-key).');
    process.exit(2);
  }
  try {
    const result = encryptDatabase({ dbFile, key: config.dbKey });
    console.log(`Encrypted ${result.encryptedTo}`);
    console.log(`Row counts: ${JSON.stringify(result.tables)}`);
    console.log(`Plaintext original kept at ${result.keptPlaintext}. Delete it once you have checked the data.`);
  } catch (err) {
    console.error(`Encryption failed: ${err.message}`);
    process.exit(1);
  }
}
