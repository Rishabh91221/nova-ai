import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { parsePricing, parseCurrency, costOf } from '../server/src/modules/usage/pricing.js';
import { signIn, PASSWORD } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', 'web');

/** A fake Ollama server: streams a fixed reply, or fails for the model named "down-llm". */
function fakeOllama() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { model } = JSON.parse(body || '{}');
      if (model === 'down-llm') {
        res.writeHead(500).end('boom');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(`${JSON.stringify({ message: { content: 'Hello ' } })}\n`);
      res.write(`${JSON.stringify({ message: { content: 'there' } })}\n`);
      res.end(`${JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 10, eval_count: 5 })}\n`);
    });
  });
  return server;
}

let srv;
let base;
let auth;
let fake;

before(async () => {
  fake = fakeOllama();
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakeBase = `http://127.0.0.1:${fake.address().port}`;
  const pricing = parsePricing('{"fake-llm":{"input":2,"output":4}}');
  srv = buildServer({
    webDir,
    providers: { ollama: { id: 'ollama', kind: 'ollama', baseUrl: fakeBase, models: ['fake-llm', 'down-llm'] } },
    pricing,
    currency: 'EUR',
    dataDir: '',
    dbFile: ':memory:',
  }, { dbFile: ':memory:' });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  auth = await signIn(srv, base);
});

after(async () => {
  auth?.restore();
  await new Promise((r) => srv.server.close(r));
  await new Promise((r) => fake.close(r));
  srv.db.close();
});

async function post(p, body) {
  const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test('pricing is parsed strictly and costs are computed per million tokens', () => {
  assert.throws(() => parsePricing('{nope'), /must be JSON/);
  assert.throws(() => parsePricing('[]'), /JSON object/);
  assert.throws(() => parsePricing('{"m":{"input":-1,"output":1}}'), /non-negative/);
  assert.equal(parseCurrency(''), 'USD');
  assert.equal(parseCurrency('eur'), 'EUR');
  assert.throws(() => parseCurrency('EURO'), /three-letter/);

  const prices = parsePricing('{"m":{"input":2,"output":4}}');
  assert.equal(costOf(prices, 'm', 1_000_000, 500_000), 4);
  assert.equal(costOf(prices, 'unpriced', 10, 10), null, 'an unpriced model has no cost');
  assert.equal(costOf(prices, 'm', null, null), 0, 'missing token counts count as zero');
});

test('a prompt goes to several models at once, each with its own reply, usage and cost', async () => {
  const { status, body } = await post('/api/v1/compare', { prompt: 'hi', models: ['echo-1', 'fake-llm'], mode: 'auto' });
  assert.equal(status, 200);
  const [echo, fake] = body.results;
  assert.equal(echo.model, 'echo-1');
  assert.equal(echo.status, 'complete');
  assert.equal(echo.text, 'Echo: hi');
  assert.equal(echo.cost, null, 'echo has no price set');

  assert.equal(fake.model, 'fake-llm');
  assert.equal(fake.provider, 'ollama');
  assert.equal(fake.locality, 'local');
  assert.equal(fake.text, 'Hello there');
  assert.deepEqual(fake.usage, { inputTokens: 10, outputTokens: 5 });
  assert.ok(Math.abs(fake.cost - 0.00004) < 1e-12, `cost is (10*2 + 5*4) per million tokens, got ${fake.cost}`);
  assert.equal(fake.currency, 'EUR');
});

test('one failing model reports its own error and does not hide the others', async () => {
  const { body } = await post('/api/v1/compare', { prompt: 'hi', models: ['fake-llm', 'down-llm'] });
  const ok = body.results.find((r) => r.model === 'fake-llm');
  const down = body.results.find((r) => r.model === 'down-llm');
  assert.equal(ok.status, 'complete');
  assert.equal(down.status, 'error');
  assert.match(down.error, /HTTP 500|provider/i);
  assert.equal(down.text, '');
});

test('comparison refuses bad input before calling any model', async () => {
  assert.equal((await post('/api/v1/compare', { prompt: '  ', models: ['echo-1', 'fake-llm'] })).status, 400);
  assert.equal((await post('/api/v1/compare', { prompt: 'x', models: ['echo-1'] })).status, 400);
  assert.equal((await post('/api/v1/compare', { prompt: 'x', models: ['echo-1', 'echo-1'] })).status, 400);
  assert.equal((await post('/api/v1/compare', { prompt: 'x', models: ['echo-1', 'a', 'b', 'c'] })).status, 400);
  const unknown = await post('/api/v1/compare', { prompt: 'x', models: ['echo-1', 'no-such-model'] });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /Unknown model/);
});

test('usage reports cost in the configured currency, and comparisons count toward it', async () => {
  const res = await fetch(`${base}/api/v1/admin/usage`);
  const body = await res.json();
  assert.equal(body.currency, 'EUR');
  const fakeRow = body.usage.find((u) => u.model === 'fake-llm');
  assert.ok(fakeRow.calls >= 1);
  assert.ok(fakeRow.cost > 0);
  const downRow = body.usage.find((u) => u.model === 'down-llm');
  assert.equal(downRow.failed, downRow.calls, 'failed calls are counted as failures');
  assert.equal(downRow.cost, null, 'a model with no price shows no cost');
});

test('the models list carries the currency for display', async () => {
  const body = await (await fetch(`${base}/api/v1/models`)).json();
  assert.equal(body.currency, 'EUR');
  assert.ok(body.models.some((m) => m.id === 'echo-1'));
});

test('non-administrators cannot read usage or start a re-index', async () => {
  await srv.accounts.createUser({ username: 'plain', password: PASSWORD, role: 'user' });
  const { token } = await srv.accounts.login('plain', PASSWORD);
  auth.restore();
  const h = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${base}/api/v1/admin/usage`, { headers: h })).status, 403);
  assert.equal((await fetch(`${base}/api/v1/admin/reindex`, { method: 'POST', headers: h })).status, 403);
});
