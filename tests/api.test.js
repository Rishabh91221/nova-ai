import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { signIn } from './helpers.js';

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
  auth.restore();
  await new Promise((r) => srv.server.close(r));
  srv.db.close();
});

async function json(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** Read an SSE response into an array of parsed events. */
async function readSse(res) {
  const out = [];
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const line = block.split('\n').find((l) => l.startsWith('data:'));
      if (line) out.push(JSON.parse(line.slice(5)));
    }
  }
  return out;
}

test('health and models endpoints respond', async () => {
  const h = await json('GET', '/api/v1/health');
  assert.equal(h.body.status, 'ok');
  const m = await json('GET', '/api/v1/models');
  assert.ok(m.body.models.some((x) => x.id === 'echo-1' && x.locality === 'local'));
});

test('conversation CRUD round-trip', async () => {
  const created = await json('POST', '/api/v1/conversations', { title: 'Plans' });
  assert.equal(created.status, 201);
  const id = created.body.id;

  const renamed = await json('PATCH', `/api/v1/conversations/${id}`, { title: 'Renamed', pinned: true });
  assert.equal(renamed.body.conversation.title, 'Renamed');
  assert.equal(renamed.body.conversation.pinned, 1);

  const list = await json('GET', '/api/v1/conversations');
  assert.equal(list.body.conversations[0].id, id, 'pinned conversation sorts first');

  const del = await json('DELETE', `/api/v1/conversations/${id}`);
  assert.equal(del.status, 204);
  assert.equal((await json('GET', `/api/v1/conversations/${id}`)).status, 404);
});

test('streaming chat persists both turns and emits ordered events', async () => {
  const conv = (await json('POST', '/api/v1/conversations', {})).body;
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: conv.id, content: 'hello world', mode: 'local' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const events = await readSse(res);

  const types = events.map((e) => e.type);
  assert.equal(types[0], 'meta');
  assert.equal(types.at(-1), 'end');
  assert.ok(types.includes('start') && types.includes('delta') && types.includes('done'));
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'Echo: hello world');

  const { body } = await json('GET', `/api/v1/conversations/${conv.id}`);
  assert.equal(body.messages.length, 2);
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[1].content, 'Echo: hello world');
  assert.equal(body.messages[1].status, 'complete');
  assert.equal(body.messages[1].provider, 'echo');
  assert.equal(body.conversation.title, 'hello world', 'first message becomes the title');
});

test('stopping a reply keeps the partial text with status stopped', async () => {
  const conv = (await json('POST', '/api/v1/conversations', {})).body;
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId: conv.id,
      content: 'one two three four five six seven eight nine ten eleven twelve',
      mode: 'local',
    }),
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let streamId = null;
  let deltas = 0;
  // Read until we have the stream id and at least one delta, then stop.
  while (!streamId || deltas < 2) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    for (const block of buf.split('\n\n').slice(0, -1)) {
      const line = block.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const ev = JSON.parse(line.slice(5));
      if (ev.type === 'meta') streamId = ev.streamId;
      if (ev.type === 'delta') deltas++;
    }
    buf = buf.split('\n\n').slice(-1)[0];
  }
  const stop = await json('POST', `/api/v1/chat/streams/${streamId}/stop`);
  assert.equal(stop.status, 202);

  // Drain the rest of the response.
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }

  const { body } = await json('GET', `/api/v1/conversations/${conv.id}`);
  const reply = body.messages[1];
  assert.equal(reply.status, 'stopped');
  assert.ok(reply.content.length > 0, 'partial reply is retained');
  assert.ok(reply.content.length < 'Echo: one two three four five six seven eight nine ten eleven twelve'.length);
});

test('validation: empty message, bad JSON, unknown conversation', async () => {
  const conv = (await json('POST', '/api/v1/conversations', {})).body;
  const empty = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: conv.id, content: '   ' }),
  });
  assert.equal(empty.status, 200); // SSE stream opens, then reports the error event
  const evs = await readSse(empty);
  assert.equal(evs.at(-1).type, 'error');

  const bad = await fetch(`${base}/api/v1/chat/stream`, { method: 'POST', body: '{nope' });
  assert.equal(bad.status, 400);

  const missing = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: 'nope', content: 'x' }),
  });
  const missingEvents = await readSse(missing);
  assert.equal(missingEvents.at(-1).type, 'error');
  assert.match(missingEvents.at(-1).message, /not found/i);
});

test('static serving blocks path traversal and serves the workspace', async () => {
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /Nova AI/);
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
  const traversal = await fetch(`${base}/..%2F..%2Fpackage.json`);
  assert.notEqual(traversal.status, 200);
});
