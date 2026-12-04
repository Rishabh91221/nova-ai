import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { openDatabase } from '../server/src/db.js';
import { ConversationRepository } from '../server/src/modules/conversations/repository.js';
import { encryptDatabase } from '../server/src/encrypt-db.js';
import { buildServer } from '../server/src/index.js';
import { signIn, ownerIn } from './helpers.js';

const require = createRequire(import.meta.url);
let hasDriver = true;
try { require.resolve('better-sqlite3-multiple-ciphers'); } catch { hasDriver = false; }
const skip = hasDriver ? false : 'run npm install to enable the encrypted-database driver';

const KEY = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const MARKER = 'secret-title-7f3a';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nova-enc-'));
}

test('an encrypted database has no readable plaintext and needs its key to open', { skip }, () => {
  const dir = tempDir();
  const file = path.join(dir, 'nova.db');
  const db = openDatabase(file, { key: KEY });
  const owner = ownerIn(db, 'owner-1');
  new ConversationRepository(db).create({ userId: owner, title: MARKER });
  db.close();

  assert.equal(fs.readFileSync(file).includes(MARKER), false, 'the title is not visible in the file');

  assert.throws(() => openDatabase(file), /not a database|could not be opened|file is not/i, 'no key is refused');
  assert.throws(() => openDatabase(file, { key: OTHER }), /does not match/, 'a wrong key is refused');

  const reopened = openDatabase(file, { key: KEY });
  assert.equal(reopened.prepare('SELECT title FROM conversations').get().title, MARKER);
  reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a malformed key is rejected before any file is touched', () => {
  const dir = tempDir();
  assert.throws(() => openDatabase(path.join(dir, 'x.db'), { key: 'short' }), /64 hexadecimal/);
  assert.equal(fs.existsSync(path.join(dir, 'x.db')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an existing plaintext database is converted in place and the original is kept', { skip }, () => {
  const dir = tempDir();
  const file = path.join(dir, 'nova.db');
  const plain = openDatabase(file);
  const owner = ownerIn(plain, 'owner-1');
  new ConversationRepository(plain).create({ userId: owner, title: MARKER });
  plain.close();
  assert.ok(fs.readFileSync(file).includes(MARKER), 'precondition: plaintext before conversion');

  const result = encryptDatabase({ dbFile: file, key: KEY });
  assert.equal(result.tables.conversations, 1);
  assert.equal(fs.readFileSync(file).includes(MARKER), false, 'the converted file is encrypted');
  assert.ok(result.tables.messages >= 0);
  assert.ok(fs.readFileSync(result.keptPlaintext).includes(MARKER), 'the plaintext original is kept as a copy');

  const db = openDatabase(file, { key: KEY });
  assert.equal(db.prepare('SELECT title FROM conversations').get().title, MARKER);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a server on an encrypted database works end to end and reports it', { skip }, async () => {
  const dir = tempDir();
  const config = {
    webDir: path.resolve(new URL('..', import.meta.url).pathname, 'web'),
    providers: {}, pricing: {}, currency: 'USD',
    dataDir: dir, storageDir: path.join(dir, 'files'), backupDir: path.join(dir, 'backups'),
    dbFile: path.join(dir, 'nova.db'), dbKey: KEY, encryptionKey: null,
    searchUrl: null, allowPrivateUrls: false, workspaceRoot: null,
    agentMaxSteps: 6, idleLockMinutes: 0,
  };
  const srv = buildServer(config);
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const auth = await signIn(srv, base);
  try {
    const conv = await (await fetch(`${base}/api/v1/conversations`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: MARKER }),
    })).json();
    const res = await fetch(`${base}/api/v1/chat/stream`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: conv.id, content: 'hello encrypted', mode: 'local' }),
    });
    await res.text();
    const transcript = await (await fetch(`${base}/api/v1/conversations/${conv.id}`)).json();
    assert.equal(transcript.messages[1].content, 'Echo: hello encrypted');

    const security = await (await fetch(`${base}/api/v1/security`)).json();
    assert.equal(security.databaseEncrypted, true);
  } finally {
    auth.restore();
    await new Promise((r) => srv.server.close(r));
    srv.db.close();
  }
  assert.equal(fs.readFileSync(path.join(dir, 'nova.db')).includes(MARKER), false);
  fs.rmSync(dir, { recursive: true, force: true });
});
