import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { signIn, PASSWORD } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', 'web');

let srv;
let base;
let auth;

before(async () => {
  srv = buildServer({ webDir, providers: {}, dataDir: '', dbFile: ':memory:' }, { dbFile: ':memory:' });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  auth = await signIn(srv, base);
});

after(async () => {
  auth?.restore();
  await new Promise((r) => srv.server.close(r));
  srv.db.close();
});

test('administrators see per-model call counts, failures and latency across accounts', async () => {
  const conv = (await (await fetch(`${base}/api/v1/conversations`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json());
  for (const content of ['one', 'two']) {
    const res = await fetch(`${base}/api/v1/chat/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: conv.id, content, mode: 'local' }),
    });
    await res.text(); // drain the stream so the turn completes
  }

  const res = await fetch(`${base}/api/v1/admin/usage`);
  assert.equal(res.status, 200);
  const body = await res.json();
  const echo = body.usage.find((u) => u.provider === 'echo' && u.model === 'echo-1');
  assert.ok(echo, 'the echo model appears in the summary');
  assert.equal(echo.calls, 2);
  assert.equal(echo.succeeded, 2);
  assert.equal(echo.failed, 0);
  assert.equal(typeof echo.avg_latency_ms, 'number');
  assert.match(body.note, /all accounts/);
});

test('usage is refused to accounts that are not administrators', async () => {
  await srv.accounts.createUser({ username: 'member', password: PASSWORD, role: 'user' });
  const { token } = await srv.accounts.login('member', PASSWORD);
  // Remove the shim first, so this request carries only the member's token.
  auth.restore();
  const res = await fetch(`${base}/api/v1/admin/usage`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.status, 403);
});
