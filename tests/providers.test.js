import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { isLocalUrl, normalizeBaseUrl, ProviderService } from '../server/src/modules/providers/providers.js';
import { ModelGateway } from '../server/src/gateway/gateway.js';
import { openDatabase } from '../server/src/db.js';
import { createCipher } from '../server/src/security/cipher.js';
import { signIn, PASSWORD, ownerIn } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', 'web');
const GOOD_KEY = 'sk-test-abcd1234';
const ENC_KEY = 'ab'.repeat(32);

/** A fake OpenAI-compatible server. It checks the key on every call, like a real provider. */
function fakeProvider() {
  const seen = [];
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${GOOD_KEY}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"bad key"}');
      return;
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        data: [{ id: 'gpt-fake-mini' }, { id: 'text-embedding-fake' }, { id: 'gpt-fake-large' }],
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        seen.push(parsed.model);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'OK' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 1 } })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    res.writeHead(404).end();
  });
  return { server, seen };
}

let srv;
let base;
let auth;
let provider;
let providerBase;

before(async () => {
  provider = fakeProvider();
  await new Promise((r) => provider.server.listen(0, '127.0.0.1', r));
  providerBase = `http://127.0.0.1:${provider.server.address().port}/v1`;
  srv = buildServer({
    webDir, providers: {}, pricing: {}, currency: 'USD', dataDir: '', dbFile: ':memory:',
    encryptionKey: ENC_KEY,
  }, { dbFile: ':memory:' });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  auth = await signIn(srv, base);
});

after(async () => {
  auth?.restore();
  await new Promise((r) => srv.server.close(r));
  await new Promise((r) => provider.server.close(r));
  srv.db.close();
});

async function call(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

test('a bad key is refused with a clear message that does not echo the key', async () => {
  const r = await call('POST', '/api/v1/admin/providers/discover', { baseUrl: providerBase, apiKey: 'sk-wrong-9999' });
  assert.equal(r.status, 401);
  assert.match(r.body.error, /rejected this key/);
  assert.equal(JSON.stringify(r.body).includes('sk-wrong'), false);
});

test('listing models returns every model the provider offers, flagging the ones that look like chat models', async () => {
  const r = await call('POST', '/api/v1/admin/providers/discover', { baseUrl: providerBase, apiKey: GOOD_KEY });
  assert.equal(r.status, 200);
  const byId = Object.fromEntries(r.body.models.map((m) => [m.id, m.likelyChat]));
  assert.equal(byId['gpt-fake-mini'], true);
  assert.equal(byId['text-embedding-fake'], false, 'embedding models are listed but not pre-selected');
});

test('an address that is not a model list is explained, not crashed on', async () => {
  const r = await call('POST', '/api/v1/admin/providers/discover', { baseUrl: `${providerBase}/nothing`, apiKey: GOOD_KEY });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /HTTP 404/);
  const bogus = await call('POST', '/api/v1/admin/providers/discover', { baseUrl: 'ftp://example.com/v1' });
  assert.equal(bogus.status, 400);
  assert.match(bogus.body.error, /must start with https/);
});

let providerId;

test('adding a provider stores the key encrypted and returns only a hint of it', async () => {
  const r = await call('POST', '/api/v1/admin/providers', {
    name: 'Fake Cloud', baseUrl: providerBase, apiKey: GOOD_KEY, models: ['gpt-fake-mini'],
  });
  assert.equal(r.status, 201);
  providerId = r.body.id;
  assert.equal(r.body.keyHint, '••••1234');
  assert.equal(JSON.stringify(r.body).includes(GOOD_KEY), false, 'the key is never returned');
  // The fake provider runs on 127.0.0.1, so it is correctly shown as on-device.
  assert.equal(r.body.local, true);

  const stored = srv.db.prepare('SELECT key_enc FROM providers WHERE id = ?').get(providerId).key_enc;
  assert.equal(Buffer.from(stored).includes(GOOD_KEY), false, 'the stored key is encrypted');
});

test('the added model appears in the model list with its provider name', async () => {
  const body = await (await fetch(`${base}/api/v1/models`)).json();
  const m = body.models.find((x) => x.id === 'gpt-fake-mini');
  assert.ok(m, 'model is listed');
  assert.equal(m.providerLabel, 'Fake Cloud');
  assert.equal(m.locality, 'local', 'loopback endpoints count as on-device');
});

test('a chat turn on the added model reaches the provider with its key and records usage', async () => {
  const conv = await (await fetch(`${base}/api/v1/conversations`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  })).json();
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: conv.id, content: 'hello', model: 'gpt-fake-mini', mode: 'local' }),
  });
  const text = await res.text();
  assert.match(text, /"text":"OK"/);
  assert.ok(provider.seen.includes('gpt-fake-mini'));
});

test('a model already offered by another provider is refused, because routing is by model name', async () => {
  const r = await call('POST', '/api/v1/admin/providers', {
    name: 'Second', baseUrl: providerBase, apiKey: GOOD_KEY, models: ['gpt-fake-mini'],
  });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /already offered by Fake Cloud/);
});

test('the test button runs a one-word round trip to a model', async () => {
  const r = await call('POST', '/api/v1/admin/providers/test', { model: 'gpt-fake-mini' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.reply, 'OK');
  assert.equal(typeof r.body.latencyMs, 'number');
});

test('stored providers can be re-listed to add more models, using the stored key', async () => {
  const r = await call('GET', `/api/v1/admin/providers/${providerId}/models`);
  assert.equal(r.status, 200);
  const mini = r.body.models.find((m) => m.id === 'gpt-fake-mini');
  assert.equal(mini.added, true);
  assert.equal(r.body.models.find((m) => m.id === 'gpt-fake-large').added, false);
});

test('adding a model to a stored provider updates routing; removing it takes the model away', async () => {
  const up = await call('PATCH', `/api/v1/admin/providers/${providerId}`, { models: ['gpt-fake-mini', 'gpt-fake-large'] });
  assert.equal(up.status, 200);
  let list = (await (await fetch(`${base}/api/v1/models`)).json()).models.map((m) => m.id);
  assert.ok(list.includes('gpt-fake-large'));

  const down = await call('PATCH', `/api/v1/admin/providers/${providerId}`, { models: ['gpt-fake-large'] });
  assert.equal(down.status, 200);
  list = (await (await fetch(`${base}/api/v1/models`)).json()).models.map((m) => m.id);
  assert.equal(list.includes('gpt-fake-mini'), false);
});

test('deleting a provider removes its models and its stored key', async () => {
  const del = await call('DELETE', `/api/v1/admin/providers/${providerId}`);
  assert.equal(del.status, 204);
  const list = (await (await fetch(`${base}/api/v1/models`)).json()).models.map((m) => m.id);
  assert.equal(list.includes('gpt-fake-large'), false);
  assert.equal(srv.db.prepare('SELECT count(*) AS n FROM providers WHERE id = ?').get(providerId).n, 0);
});

test('a local server is marked on-device; a cloud name is marked cloud', () => {
  assert.equal(isLocalUrl('http://127.0.0.1:8080/v1'), true);
  assert.equal(isLocalUrl('http://192.168.1.20:1234/v1'), true);
  assert.equal(isLocalUrl('https://api.openai.com/v1'), false);
  assert.equal(normalizeBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
});

test('without NOVA_ENCRYPTION_KEY a key cannot be stored, and nothing is written', () => {
  const db = openDatabase(':memory:');
  ownerIn(db, 'x');
  const gateway = new ModelGateway([]);
  const svc = new ProviderService({ db, cipher: null, gateway });
  assert.throws(
    () => svc.add({ name: 'No Cipher', baseUrl: 'https://api.example.com/v1', apiKey: GOOD_KEY, models: ['m1'] }),
    /Set NOVA_ENCRYPTION_KEY first/,
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM providers').get().n, 0);
  // A keyless local server needs no cipher at all.
  const local = svc.add({ name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', apiKey: null, models: ['local-model'] });
  assert.equal(local.local, true);
  assert.equal(local.keyHint, null);
  db.close();
});

test('providers survive a restart: they are registered again from the database', () => {
  const db = openDatabase(':memory:');
  const cipher = createCipher(ENC_KEY);
  const first = new ProviderService({ db, cipher, gateway: new ModelGateway([]) });
  first.add({ name: 'Persisted', baseUrl: 'https://api.example.com/v1', apiKey: GOOD_KEY, models: ['persisted-model'] });

  const restartedGateway = new ModelGateway([]);
  const restarted = new ProviderService({ db, cipher, gateway: restartedGateway });
  assert.deepEqual(restarted.loadAll(), []);
  assert.ok(restartedGateway.listModels().some((m) => m.id === 'persisted-model'));

  // Without the encryption key, the encrypted provider is reported, not silently used.
  const keyless = new ProviderService({ db, cipher: null, gateway: new ModelGateway([]) });
  const problems = keyless.loadAll();
  assert.equal(problems.length, 1);
  assert.match(problems[0], /NOVA_ENCRYPTION_KEY/);
  db.close();
});

test('non-administrators cannot see or change providers', async () => {
  await srv.accounts.createUser({ username: 'member2', password: PASSWORD, role: 'user' });
  const { token } = await srv.accounts.login('member2', PASSWORD);
  auth.restore();
  const h = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/api/v1/admin/providers`, { headers: h })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/admin/providers`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'x', baseUrl: 'https://a.example/v1', models: ['m'] }) })).status, 403);
});
