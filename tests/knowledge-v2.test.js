import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chunkPages, CHUNKER_VERSION } from '../server/src/modules/files/extract.js';
import { createEmbedder, OpenAICompatEmbedder } from '../server/src/modules/knowledge/embeddings.js';
import { FilesService } from '../server/src/modules/files/files-service.js';
import { openDatabase } from '../server/src/db.js';
import { ownerIn } from './helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('consecutive chunks overlap, and no chunk exceeds the size limit', () => {
  const text = Array.from({ length: 60 }, (_, i) => `Sentence ${i} carries detail number ${i * 7} about the subject.`).join(' ');
  const chunks = chunkPages([{ locator: 'page 1', text }]);
  assert.ok(chunks.length >= 3);
  assert.ok(chunks.every((c) => c.text.length <= 1000), 'every chunk fits the size limit');
  for (let i = 1; i < chunks.length; i++) {
    const head = chunks[i].text.slice(0, 60);
    const prevEnd = chunks[i - 1].text;
    // The opening words of each chunk appear at the end of the chunk before it.
    const firstWords = head.split(' ').slice(0, 3).join(' ');
    assert.ok(prevEnd.includes(firstWords), `chunk ${i} repeats the end of chunk ${i - 1}`);
  }
});

test('overlap never crosses a page boundary', () => {
  const pages = [
    { locator: 'page 1', text: 'a'.repeat(900) + ' tail-of-page-one' },
    { locator: 'page 2', text: 'Opening words on page two.' },
  ];
  const chunks = chunkPages(pages);
  const page2 = chunks.find((c) => c.locator === 'page 2');
  assert.ok(!page2.text.includes('tail-of-page-one'));
});

test('a file indexed by an older chunker is re-read in place, and the file keeps its original', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-reindex-'));
  const db = openDatabase(':memory:');
  const owner = ownerIn(db, 'owner-r');
  const files = new FilesService({ db, storageDir: dir });
  const body = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}. ${'filler words '.repeat(12)}`).join('\n\n');
  const { file } = files.upload({ name: 'notes.txt', buffer: Buffer.from(body), userId: owner });
  await files.whenIdle();
  assert.equal(db.prepare('SELECT chunker FROM files WHERE id = ?').get(file.id).chunker, CHUNKER_VERSION);

  // Simulate a file indexed before overlap existed.
  db.prepare('UPDATE files SET chunker = 1 WHERE id = ?').run(file.id);
  const queued = files.reindexStale();
  assert.equal(queued, 1);
  await files.whenIdle();
  assert.equal(db.prepare('SELECT chunker FROM files WHERE id = ?').get(file.id).chunker, CHUNKER_VERSION);
  assert.equal(files.reindexStale(), 0, 'nothing left to re-read');
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an OpenAI-compatible embeddings server supplies vectors, ordered by index and normalized', async () => {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const { input } = JSON.parse(raw);
      // Return the rows out of order to prove they are matched by index.
      const data = input.map((text, index) => ({ index, embedding: [text.length, 0, 3] })).reverse();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    const embedder = createEmbedder({ NOVA_EMBED_MODEL: 'local-embed', NOVA_EMBED_BACKEND: 'openai-compatible', NOVA_EMBED_URL: base });
    assert.ok(embedder instanceof OpenAICompatEmbedder);
    assert.equal(embedder.id, 'openai-compatible:local-embed');
    const [a, b] = await embedder.embed(['ab', 'abcd']);
    assert.equal(embedder.dim, 3);
    // Row 0 was "ab" (length 2), row 1 was "abcd" (length 4), before normalization.
    assert.ok(Math.abs(a[0] * a[0] + a[1] * a[1] + a[2] * a[2] - 1) < 1e-6, 'vectors are unit length');
    assert.ok(a[0] < b[0], 'the first input keeps its own vector');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('embedding configuration is checked at startup with clear messages', () => {
  assert.throws(() => createEmbedder({ NOVA_EMBED_MODEL: 'm', NOVA_EMBED_BACKEND: 'openai-compatible' }), /NOVA_EMBED_URL is required/);
  assert.throws(() => createEmbedder({ NOVA_EMBED_MODEL: 'm', NOVA_EMBED_BACKEND: 'mystery' }), /Unknown NOVA_EMBED_BACKEND/);
  assert.equal(createEmbedder({}).id.startsWith('hash-ngram'), true, 'the built-in embedder remains the default');
});
