import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { openDatabase } from '../server/src/db.js';
import { ConversationRepository } from '../server/src/modules/conversations/repository.js';
import { hashPassword, verifyPassword, MIN_PASSWORD_CHARS } from '../server/src/modules/auth/accounts.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', 'web');
const PW = 'correct horse battery';

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nova-acct-${name}-`));
}

/** Start a server on a fresh file database (restore needs a real file). */
async function start(dir, extra = {}) {
  const srv = buildServer(
    { webDir, providers: {}, backupDir: path.join(dir, 'backups'), encryptionKey: null, workspaceRoot: null, ...extra },
    { dbFile: path.join(dir, 'nova.db'), storageDir: path.join(dir, 'files') },
  );
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  srv.base = `http://127.0.0.1:${srv.server.address().port}`;
  // Every request uses an explicit token, so each test controls who is signed in.
  srv.as = (token) => async (method, p, body, extraHeaders = {}) => {
    const res = await fetch(srv.base + p, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  srv.stop = async () => {
    await srv.agents.whenIdle();
    await srv.files.whenIdle();
    await new Promise((r) => srv.server.close(r));
    srv.db.close();
  };
  return srv;
}

test('password hashing is salted, verifies, and never equals the plain password', async () => {
  const h1 = await hashPassword(PW);
  const h2 = await hashPassword(PW);
  assert.notEqual(h1, h2, 'each hash has its own salt');
  assert.ok(!h1.includes(PW));
  assert.equal(await verifyPassword(PW, h1), true);
  assert.equal(await verifyPassword('wrong password here', h1), false);
  assert.equal(await verifyPassword(PW, 'not-a-hash'), false);
});

test('setup creates the first admin once, then sign-in and sign-out work', async () => {
  const dir = tmpDir('setup');
  const srv = await start(dir);
  const anon = srv.as(null);
  try {
    assert.equal((await anon('GET', '/api/v1/conversations')).status, 401, 'API needs a session');
    assert.equal((await anon('GET', '/api/v1/health')).status, 200, 'health stays public');
    assert.equal((await anon('GET', '/api/v1/auth/status')).body.setupRequired, true);

    const weak = await anon('POST', '/api/v1/auth/setup', { username: 'ada', password: 'short' });
    assert.equal(weak.status, 400);
    assert.match(weak.body.error, new RegExp(`${MIN_PASSWORD_CHARS} characters`));

    const setup = await anon('POST', '/api/v1/auth/setup', { username: 'Ada', password: PW });
    assert.equal(setup.status, 201);
    assert.equal(setup.body.user.role, 'admin');
    assert.equal(setup.body.user.username, 'ada', 'usernames are normalized');
    assert.equal((await anon('POST', '/api/v1/auth/setup', { username: 'x', password: PW })).status, 409, 'setup is one-time');

    const me = await srv.as(setup.body.token)('GET', '/api/v1/auth/me');
    assert.equal(me.body.user.username, 'ada');

    const wrong = await anon('POST', '/api/v1/auth/login', { username: 'ada', password: 'nope nope nope' });
    const unknown = await anon('POST', '/api/v1/auth/login', { username: 'nobody', password: PW });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.body.error, unknown.body.error, 'unknown and wrong users look the same');

    await srv.as(setup.body.token)('POST', '/api/v1/auth/logout');
    assert.equal((await srv.as(setup.body.token)('GET', '/api/v1/conversations')).status, 401, 'logout revokes the token');
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('repeated failed sign-ins are rate limited', async () => {
  const dir = tmpDir('rate');
  const srv = await start(dir);
  const anon = srv.as(null);
  try {
    await anon('POST', '/api/v1/auth/setup', { username: 'ada', password: PW });
    for (let i = 0; i < 5; i++) {
      assert.equal((await anon('POST', '/api/v1/auth/login', { username: 'ada', password: 'wrong wrong wrong' })).status, 401);
    }
    const limited = await anon('POST', '/api/v1/auth/login', { username: 'ada', password: PW });
    assert.equal(limited.status, 429, 'correct password is refused while locked out');
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('users never see or change each other\'s data', async () => {
  const dir = tmpDir('isolation');
  const srv = await start(dir);
  const anon = srv.as(null);
  try {
    const ada = (await anon('POST', '/api/v1/auth/setup', { username: 'ada', password: PW })).body;
    const adaAs = srv.as(ada.token);
    await adaAs('POST', '/api/v1/admin/users', { username: 'bob', password: PW, role: 'user' });
    const bob = (await anon('POST', '/api/v1/auth/login', { username: 'bob', password: PW })).body;
    const bobAs = srv.as(bob.token);

    // Ada's conversation, memory and file.
    const conv = (await adaAs('POST', '/api/v1/conversations', { title: 'Ada private plans' })).body;
    const mem = (await adaAs('POST', '/api/v1/memories', { content: 'Ada prefers tea' })).body;
    const up = await fetch(`${srv.base}/api/v1/files`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ada.token}`, 'x-filename': 'secret.txt', 'content-type': 'application/octet-stream' },
      body: 'The vault code is kept in the blue binder.',
    });
    const file = (await up.json()).file;

    assert.equal((await bobAs('GET', `/api/v1/conversations/${conv.id}`)).status, 404);
    assert.equal((await bobAs('PATCH', `/api/v1/conversations/${conv.id}`, { title: 'hijacked' })).status, 404);
    assert.equal((await bobAs('DELETE', `/api/v1/conversations/${conv.id}`)).status, 404);
    assert.equal((await bobAs('GET', '/api/v1/conversations')).body.conversations.length, 0);
    assert.equal((await bobAs('GET', '/api/v1/conversations?q=Ada')).body.conversations.length, 0, 'search is scoped too');
    assert.equal((await bobAs('GET', `/api/v1/files/${file.id}`)).status, 404);
    assert.equal((await bobAs('DELETE', `/api/v1/files/${file.id}`)).status, 404);
    assert.equal((await bobAs('GET', '/api/v1/files')).body.files.length, 0);
    assert.equal((await bobAs('DELETE', `/api/v1/memories/${mem.id}`)).status, 404);
    assert.equal((await bobAs('GET', '/api/v1/memories')).body.memories.length, 0);

    // Bob's chat cannot be grounded on Ada's file, and cannot write into Ada's conversation.
    const bobConv = (await bobAs('POST', '/api/v1/conversations', {})).body;
    const streamOwnedByAda = await fetch(`${srv.base}/api/v1/chat/stream`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bob.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: conv.id, content: 'hello' }),
    });
    const text = await streamOwnedByAda.text();
    assert.match(text, /Conversation not found/);
    assert.equal((await adaAs('GET', `/api/v1/conversations/${conv.id}`)).body.messages.length, 0, 'nothing written by bob');
    assert.equal((await bobAs('GET', `/api/v1/conversations/${bobConv.id}`)).status, 200);

    // Same bytes uploaded by both users are two records, so neither reveals the other's file.
    const bobUp = await fetch(`${srv.base}/api/v1/files`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bob.token}`, 'x-filename': 'copy.txt', 'content-type': 'application/octet-stream' },
      body: 'The vault code is kept in the blue binder.',
    });
    const bobFile = (await bobUp.json()).file;
    assert.equal(bobUp.status, 201, 'the same content is not treated as already present for another user');
    assert.notEqual(bobFile.id, file.id);
    await adaAs('DELETE', `/api/v1/files/${file.id}`);
    assert.equal((await bobAs('GET', `/api/v1/files/${bobFile.id}`)).status, 200, 'deleting Ada\'s copy leaves Bob\'s intact');

    // Agent runs and code repositories are scoped as well.
    const run = (await adaAs('POST', '/api/v1/agent-runs', { goal: 'Summarize my notes' })).body;
    assert.equal((await bobAs('GET', `/api/v1/agent-runs/${run.id}`)).status, 404);
    assert.equal((await bobAs('GET', '/api/v1/agent-runs')).body.runs.length, 0);
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only administrators manage accounts, backups and restores', async () => {
  const dir = tmpDir('roles');
  const srv = await start(dir);
  const anon = srv.as(null);
  try {
    const ada = (await anon('POST', '/api/v1/auth/setup', { username: 'ada', password: PW })).body;
    await srv.as(ada.token)('POST', '/api/v1/admin/users', { username: 'bob', password: PW });
    const bob = (await anon('POST', '/api/v1/auth/login', { username: 'bob', password: PW })).body;
    const bobAs = srv.as(bob.token);
    assert.equal(bob.user.role, 'user');
    assert.equal((await bobAs('GET', '/api/v1/admin/users')).status, 403);
    assert.equal((await bobAs('POST', '/api/v1/admin/users', { username: 'eve', password: PW, role: 'admin' })).status, 403);
    assert.equal((await bobAs('POST', '/api/v1/admin/backup')).status, 403);
    assert.equal((await bobAs('GET', '/api/v1/admin/backups')).status, 403);
    assert.equal((await bobAs('POST', '/api/v1/admin/restore', { name: 'x', confirm: 'RESTORE' })).status, 403);
    assert.equal((await srv.as(ada.token)('GET', '/api/v1/admin/users')).body.users.length, 2);
  } finally {
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a backup can be restored from the UI: staged, verified, and applied at the next start', async () => {
  const dir = tmpDir('restore');
  const srv = await start(dir);
  const admin = (await srv.as(null)('POST', '/api/v1/auth/setup', { username: 'ada', password: PW })).body;
  const as = srv.as(admin.token);
  await as('POST', '/api/v1/conversations', { title: 'Saved before backup' });
  const backup = (await as('POST', '/api/v1/admin/backup')).body;
  await as('POST', '/api/v1/conversations', { title: 'Written after backup' });

  // Nothing is restored without the explicit confirmation word, and an unknown backup is refused.
  assert.equal((await as('POST', '/api/v1/admin/restore', { name: backup.file })).status, 400);
  assert.equal((await as('POST', '/api/v1/admin/restore', { name: '../../etc/passwd', confirm: 'RESTORE' })).status, 404);

  const listed = (await as('GET', '/api/v1/admin/backups')).body.backups;
  assert.ok(listed.some((b) => b.name === backup.file));
  const staged = await as('POST', '/api/v1/admin/restore', { name: backup.file, confirm: 'RESTORE' });
  assert.equal(staged.status, 202);
  assert.equal(staged.body.restartRequired, true);
  assert.equal((await as('GET', '/api/v1/admin/restore')).body.pending, true);
  // The live server still has the newer data until it restarts.
  assert.equal((await as('GET', '/api/v1/conversations')).body.conversations.length, 2);

  await srv.stop();

  // Restart: the staged file is verified and swapped in before the database opens.
  const restarted = await start(dir);
  try {
    const titles = restarted.repo.list({ userId: restarted.db.prepare('SELECT id FROM users').get().id })
      .map((c) => c.title);
    assert.deepEqual(titles, ['Saved before backup']);
    const kept = fs.readdirSync(dir).filter((n) => n.includes('.before-restore-'));
    assert.ok(kept.length >= 1, 'the previous database is kept');
    assert.equal(fs.existsSync(path.join(dir, 'nova.db.restore-tmp')), false);
  } finally {
    await restarted.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the first account claims conversations that predate accounts', async () => {
  const dir = tmpDir('legacy');
  const file = path.join(dir, 'nova.db');
  // A database from before accounts: conversations exist with no owner.
  const legacy = openDatabase(file);
  legacy.prepare("INSERT INTO conversations (id, title, mode, created_at, updated_at) VALUES ('old', 'Old chat', 'auto', ?, ?)")
    .run(new Date().toISOString(), new Date().toISOString());
  legacy.close();

  const srv = buildServer({ webDir, providers: {}, backupDir: path.join(dir, 'b') }, { dbFile: file, storageDir: path.join(dir, 'f') });
  try {
    const { user } = await srv.accounts.createUser({ username: 'ada', password: PW, role: 'admin' }).then((u) => ({ user: u }));
    const repo = new ConversationRepository(srv.db);
    assert.equal(repo.list({ userId: user.id })[0].title, 'Old chat');
  } finally {
    srv.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
