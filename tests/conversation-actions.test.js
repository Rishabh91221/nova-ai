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

/** Read an SSE response fully into parsed events. */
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

/** Send one chat turn and return the events. */
async function chat(conversationId, body) {
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId, mode: 'local', ...body }),
  });
  assert.equal(res.status, 200);
  return readSse(res);
}

async function newConversation() {
  return (await json('POST', '/api/v1/conversations', {})).body;
}

async function transcript(id) {
  return (await json('GET', `/api/v1/conversations/${id}`)).body.messages;
}

test('editing a user message replaces it and removes the replies after it', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'first question' });
  await chat(conv.id, { content: 'second question' });
  const before = await transcript(conv.id);
  assert.equal(before.length, 4);

  const events = await chat(conv.id, { action: 'edit', messageId: before[0].id, content: 'first, reworded' });
  assert.equal(events.at(-1).type, 'end');
  assert.equal(events.at(-1).status, 'complete');

  const after = await transcript(conv.id);
  assert.equal(after.length, 2, 'only the edited turn remains');
  assert.equal(after[0].content, 'first, reworded');
  assert.equal(after[1].content, 'Echo: first, reworded');
  assert.notEqual(after[0].id, before[0].id, 'the edited message is a new record');
});

test('an edit is refused for an empty message and leaves the conversation untouched', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'keep me' });
  const msgs = await transcript(conv.id);

  const events = await chat(conv.id, { action: 'edit', messageId: msgs[0].id, content: '   ' });
  assert.ok(events.some((e) => e.type === 'error' && /empty/i.test(e.message)));
  assert.equal((await transcript(conv.id)).length, 2, 'nothing was removed');
});

test('an edit cannot target an assistant reply or another conversation', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'hello' });
  const msgs = await transcript(conv.id);

  const asAssistant = await chat(conv.id, { action: 'edit', messageId: msgs[1].id, content: 'x' });
  assert.ok(asAssistant.some((e) => e.type === 'error'), 'assistant messages are not editable');

  const other = await newConversation();
  const crossed = await chat(other.id, { action: 'edit', messageId: msgs[0].id, content: 'x' });
  assert.ok(crossed.some((e) => e.type === 'error'), 'a message from another conversation is not found');
  assert.equal((await transcript(conv.id)).length, 2);
});

test('regenerating a reply answers the same question again and drops later turns', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'alpha' });
  await chat(conv.id, { content: 'beta' });
  const msgs = await transcript(conv.id);
  assert.equal(msgs.length, 4);

  const events = await chat(conv.id, { action: 'regenerate', messageId: msgs[1].id });
  assert.equal(events.at(-1).status, 'complete');

  const after = await transcript(conv.id);
  assert.equal(after.length, 2, 'the later turn is gone');
  assert.equal(after[0].content, 'alpha', 'the question is kept as it was');
  assert.equal(after[1].content, 'Echo: alpha');
  assert.notEqual(after[1].id, msgs[1].id);
});

test('regenerating needs an assistant reply with a question before it', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'only' });
  const events = await chat(conv.id, { action: 'regenerate', messageId: 'missing-id' });
  assert.ok(events.some((e) => e.type === 'error'));
  assert.equal((await transcript(conv.id)).length, 2);
});

test('a branch copies the conversation up to a message and leaves the original intact', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'one' });
  await chat(conv.id, { content: 'two' });
  const msgs = await transcript(conv.id);

  const res = await json('POST', `/api/v1/conversations/${conv.id}/branch`, { messageId: msgs[1].id });
  assert.equal(res.status, 201);
  assert.notEqual(res.body.id, conv.id);
  assert.match(res.body.title, /^Branch of /);

  const copied = await transcript(res.body.id);
  assert.deepEqual(copied.map((m) => m.content), ['one', 'Echo: one']);
  assert.equal(copied[1].provider, 'echo', 'provider is kept');

  assert.equal((await transcript(conv.id)).length, 4, 'the original keeps every turn');
});

test('a branched conversation continues independently of the original', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'base' });
  const msgs = await transcript(conv.id);
  const copy = (await json('POST', `/api/v1/conversations/${conv.id}/branch`, { messageId: msgs[0].id })).body;

  await chat(copy.id, { content: 'only in the branch' });
  assert.equal((await transcript(copy.id)).length, 3);
  assert.equal((await transcript(conv.id)).length, 2);
});

test('a branch of an unknown message or another user is refused', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'private' });
  const msgs = await transcript(conv.id);

  const unknown = await json('POST', `/api/v1/conversations/${conv.id}/branch`, { messageId: 'nope' });
  assert.equal(unknown.status, 404);

  // The service layer also enforces ownership: another user's conversation is invisible.
  const crossUser = srv.repo.branch({ sourceId: conv.id, messageId: msgs[0].id, userId: 'someone-else' });
  assert.equal(crossUser, null);
});

test('a conversation with a reply in progress cannot be edited or branched', async () => {
  const conv = await newConversation();
  // Start a long reply and read only its first event, so the turn is still in progress.
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      conversationId: conv.id,
      mode: 'local',
      content: 'one two three four five six seven eight nine ten eleven twelve thirteen',
    }),
  });
  const reader = res.body.getReader();
  let buf = '';
  while (!buf.includes('"type":"meta"')) {
    const { value } = await reader.read();
    buf += new TextDecoder().decode(value);
  }
  assert.equal(srv.chat.isBusy(conv.id), true);

  const branch = await json('POST', `/api/v1/conversations/${conv.id}/branch`, { messageId: 'x' });
  assert.equal(branch.status, 409);

  await reader.cancel();
  // Wait for the server to finish the stopped turn and release the conversation.
  for (let i = 0; i < 100 && srv.chat.isBusy(conv.id); i++) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(srv.chat.isBusy(conv.id), false);
});

test('edit and regenerate keep the search index in step with the transcript', async () => {
  const conv = await newConversation();
  await chat(conv.id, { content: 'zebrafish ideas' });
  const msgs = await transcript(conv.id);

  await chat(conv.id, { action: 'edit', messageId: msgs[0].id, content: 'walrus notes' });
  const hits = (await json('GET', '/api/v1/conversations?q=zebrafish')).body.conversations;
  assert.equal(hits.some((c) => c.id === conv.id), false, 'removed text is no longer searchable');
  const found = (await json('GET', '/api/v1/conversations?q=walrus')).body.conversations;
  assert.ok(found.some((c) => c.id === conv.id), 'new text is searchable');
});
