import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/src/db.js';
import { ConversationRepository } from '../server/src/modules/conversations/repository.js';
import { ownerIn } from './helpers.js';

test('migrations are idempotent across reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-db-'));
  const file = path.join(dir, 'nova.db');
  const db1 = openDatabase(file);
  db1.close();
  const db2 = openDatabase(file);
  const versions = db2.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version);
  assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7]);
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a reply left streaming by a crash is marked as an error on next open', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-db-'));
  const file = path.join(dir, 'nova.db');
  const db1 = openDatabase(file);
  const repo = new ConversationRepository(db1);
  const conv = repo.create({ userId: ownerIn(db1), title: 'crash' });
  const msg = repo.addMessage({ conversationId: conv.id, role: 'assistant', content: 'partial', status: 'streaming' });
  db1.close(); // simulate a crash: no finishMessage was called

  const db2 = openDatabase(file);
  const after = new ConversationRepository(db2).getMessage(msg.id);
  assert.equal(after.status, 'error');
  assert.match(after.error, /Interrupted/);
  db2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('deleting a conversation cascades to its messages', () => {
  const db = openDatabase(':memory:');
  const repo = new ConversationRepository(db);
  const userId = ownerIn(db);
  const conv = repo.create({ userId });
  repo.addMessage({ conversationId: conv.id, role: 'user', content: 'x' });
  assert.equal(repo.delete(conv.id, userId), true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM messages').get().n, 0);
  db.close();
});

test('search escapes LIKE wildcards so % and _ are literal', () => {
  const db = openDatabase(':memory:');
  const repo = new ConversationRepository(db);
  const userId = ownerIn(db);
  const a = repo.create({ userId, title: '100% sure' });
  repo.create({ userId, title: 'anything else' });
  const hits = repo.search('100%', userId);
  assert.deepEqual(hits.map((h) => h.id), [a.id]);
  db.close();
});

test('conversations are invisible to other owners', () => {
  const db = openDatabase(':memory:');
  const repo = new ConversationRepository(db);
  const alice = ownerIn(db, 'alice');
  const bob = ownerIn(db, 'bob');
  const conv = repo.create({ userId: alice, title: 'Alice only' });
  assert.equal(repo.get(conv.id, bob), null);
  assert.equal(repo.list({ userId: bob }).length, 0);
  assert.equal(repo.search('Alice', bob).length, 0);
  assert.equal(repo.delete(conv.id, bob), false, 'bob cannot delete alice\'s conversation');
  assert.ok(repo.get(conv.id, alice));
  db.close();
});
