import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sseData } from '../server/src/gateway/adapters/openai.js';
import { createOpenAIAdapter } from '../server/src/gateway/adapters/openai.js';
import { createOllamaAdapter } from '../server/src/gateway/adapters/ollama.js';
import { GatewayError } from '../server/src/gateway/gateway.js';

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
}

async function collect(iter) {
  const out = [];
  for await (const x of iter) out.push(x);
  return out;
}

test('sseData splits events that arrive across chunk boundaries', async () => {
  const body = streamOf(['data: {"a":1}\n', '\ndata: [DO', 'NE]\n\n']);
  const got = await collect(sseData(body));
  assert.deepEqual(got, ['{"a":1}', '[DONE]']);
});

test('openai adapter streams deltas, sends key server-side, reads usage', async () => {
  const realFetch = globalThis.fetch;
  let sentAuth = null;
  globalThis.fetch = async (url, init) => {
    sentAuth = init.headers.authorization;
    return new Response(streamOf([
      'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
      'data: [DONE]\n\n',
    ]), { status: 200 });
  };
  try {
    const adapter = createOpenAIAdapter({ id: 'openai', baseUrl: 'https://x.test/v1', apiKey: 'sk-test', models: ['m1'] });
    const events = await collect(adapter.stream({ model: 'm1', messages: [] }));
    assert.equal(sentAuth, 'Bearer sk-test');
    assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'Hello');
    const done = events.at(-1);
    assert.equal(done.type, 'done');
    assert.deepEqual(done.usage, { inputTokens: 5, outputTokens: 2 });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('openai adapter maps HTTP errors to provider_error without leaking the key', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('nope', { status: 401 });
  try {
    const adapter = createOpenAIAdapter({ id: 'openai', baseUrl: 'https://x.test/v1', apiKey: 'sk-secret', models: ['m1'] });
    await assert.rejects(
      collect(adapter.stream({ model: 'm1', messages: [] })),
      (e) => e.message.includes('401') && !e.message.includes('sk-secret'),
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('ollama adapter parses NDJSON and reports unreachable servers clearly', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(streamOf([
    '{"message":{"content":"A"},"done":false}\n{"message":{"content":"B"},"done":false}\n',
    '{"done":true,"prompt_eval_count":4,"eval_count":2,"done_reason":"stop"}\n',
  ]), { status: 200 });
  try {
    const adapter = createOllamaAdapter({ id: 'ollama', baseUrl: 'http://ollama.test', models: ['l1'] });
    const events = await collect(adapter.stream({ model: 'l1', messages: [] }));
    assert.equal(events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), 'AB');
    assert.deepEqual(events.at(-1).usage, { inputTokens: 4, outputTokens: 2 });
  } finally {
    globalThis.fetch = realFetch;
  }

  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  try {
    const adapter = createOllamaAdapter({ id: 'ollama', baseUrl: 'http://127.0.0.1:1', models: ['l1'] });
    await assert.rejects(collect(adapter.stream({ model: 'l1', messages: [] })), (e) => e instanceof GatewayError && e.code === 'provider_unreachable');
  } finally {
    globalThis.fetch = realFetch;
  }
});
