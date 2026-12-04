import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelGateway, GatewayError } from '../server/src/gateway/gateway.js';
import { createEchoAdapter } from '../server/src/gateway/adapters/echo.js';

function fakeCloud() {
  return {
    id: 'cloudy',
    kind: 'cloud',
    models: [{ id: 'big-1', capabilities: ['text', 'streaming', 'vision'] }],
    async *stream() {
      yield { type: 'delta', text: 'hi' };
      yield { type: 'done', usage: { inputTokens: 3, outputTokens: 1 }, finishReason: 'stop' };
    },
  };
}

test('auto mode prefers a local model when no model is named', () => {
  const g = new ModelGateway([fakeCloud(), createEchoAdapter()]);
  assert.equal(g.route({ mode: 'auto' }).id, 'echo-1');
});

test('local mode never routes to a cloud provider', () => {
  const g = new ModelGateway([fakeCloud()]);
  assert.throws(() => g.route({ mode: 'local' }), (e) => e instanceof GatewayError && e.code === 'no_model');
});

test('cloud mode routes only to cloud providers', () => {
  const g = new ModelGateway([createEchoAdapter(), fakeCloud()]);
  assert.equal(g.route({ mode: 'cloud' }).locality, 'cloud');
});

test('unsupported capability is rejected before any inference', () => {
  const g = new ModelGateway([createEchoAdapter()]);
  assert.throws(
    () => g.route({ mode: 'auto', requires: ['vision'] }),
    (e) => e instanceof GatewayError && e.code === 'capability_unsupported',
  );
});

test('an explicitly named model must exist in the requested mode', () => {
  const g = new ModelGateway([createEchoAdapter(), fakeCloud()]);
  assert.equal(g.route({ model: 'big-1', mode: 'cloud' }).provider, 'cloudy');
  assert.throws(() => g.route({ model: 'big-1', mode: 'local' }), GatewayError);
});

test('registry listing never exposes credentials and marks locality', () => {
  const g = new ModelGateway([createEchoAdapter(), fakeCloud()]);
  const list = g.listModels();
  assert.deepEqual(list.map((m) => m.locality).sort(), ['cloud', 'local']);
  for (const m of list) assert.equal('apiKey' in m, false);
});

test('stream normalizes events and stamps provider identity and locality', async () => {
  const g = new ModelGateway([createEchoAdapter()]);
  const events = [];
  for await (const ev of g.stream({ mode: 'auto', messages: [{ role: 'user', content: 'yo there' }] })) {
    events.push(ev);
  }
  assert.equal(events[0].type, 'start');
  assert.equal(events[0].provider, 'echo');
  assert.equal(events[0].locality, 'local');
  const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
  assert.equal(text, 'Echo: yo there');
  assert.equal(events.at(-1).type, 'done');
});

test('duplicate provider ids are rejected', () => {
  assert.throws(() => new ModelGateway([createEchoAdapter(), createEchoAdapter()]), /Duplicate/);
});
