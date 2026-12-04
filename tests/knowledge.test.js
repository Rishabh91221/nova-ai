import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildServer } from '../server/src/index.js';
import { signIn } from './helpers.js';
import { toMatchQuery } from '../server/src/modules/knowledge/fts.js';
import { chunkPages, hasTool, stripHtml } from '../server/src/modules/files/extract.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, '..', 'web');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-kb-'));

let srv;
let base;
let auth;

before(async () => {
  srv = buildServer(
    { webDir, providers: {}, backupDir: path.join(tmp, 'backups') },
    { dbFile: ':memory:', storageDir: path.join(tmp, 'files') },
  );
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  auth = await signIn(srv, base);
});

after(async () => {
  auth.restore();
  await srv.files.whenIdle();
  await new Promise((r) => srv.server.close(r));
  srv.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function api(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, body: data };
}

async function upload(name, content) {
  const res = await fetch(`${base}/api/v1/files`, {
    method: 'POST',
    headers: { 'x-filename': encodeURIComponent(name), 'content-type': 'application/octet-stream' },
    body: content,
  });
  return { status: res.status, body: await res.json() };
}

async function waitForFile(id) {
  await srv.files.whenIdle();
  return (await api('GET', `/api/v1/files/${id}`)).body.file;
}

// ----- full-text query safety -----

test('search input cannot inject FTS syntax', () => {
  assert.equal(toMatchQuery('  '), null);
  assert.equal(toMatchQuery('"'), null);
  assert.equal(toMatchQuery('hello OR world'), '"hello" "OR" "world"');
  assert.equal(toMatchQuery('a"b NEAR(c d)'), '"a" "b" "NEAR" "c" "d"');
  assert.equal(toMatchQuery('café 東京'), '"café" "東京"');
});

test('a search with only punctuation returns no results instead of an error', async () => {
  const res = await api('GET', '/api/v1/conversations?q=' + encodeURIComponent('"*()'));
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(res.body.conversations));
});

test('conversation search finds messages by full-text match', async () => {
  const conv = (await api('POST', '/api/v1/conversations', { title: 'Untitled chat' })).body;
  const stream = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: conv.id, content: 'remember the zebra crossing', mode: 'local' }),
  });
  await stream.text();
  const hit = await api('GET', '/api/v1/conversations?q=zebra');
  assert.ok(hit.body.conversations.some((c) => c.id === conv.id));
  const miss = await api('GET', '/api/v1/conversations?q=giraffe');
  assert.ok(!miss.body.conversations.some((c) => c.id === conv.id));
});

// ----- chunking and extraction -----

test('chunks keep their page locator and respect the size limit', () => {
  const pages = [
    { locator: 'page 1', text: 'Alpha.\n\nBeta.' },
    { locator: 'page 2', text: 'x'.repeat(2500) },
  ];
  const chunks = chunkPages(pages, 1000);
  assert.equal(chunks[0].locator, 'page 1');
  assert.ok(chunks.filter((c) => c.locator === 'page 2').every((c) => c.text.length <= 1000));
  assert.ok(chunks.some((c) => c.text.includes('Alpha.')));
});

test('html is stripped of tags and scripts', () => {
  const text = stripHtml('<html><script>evil()</script><p>Hello &amp; <b>welcome</b></p></html>');
  assert.match(text, /Hello & welcome/);
  assert.doesNotMatch(text, /evil|<|>/);
});

// ----- ingestion -----

test('a text file is ingested, indexed, and searchable', async () => {
  const up = await upload('notes.md', '# Trip\n\nThe harbour festival starts on Friday night.\n');
  assert.equal(up.status, 201);
  const file = await waitForFile(up.body.file.id);
  assert.equal(file.status, 'ready');
  assert.equal(file.extractor, 'text');
  assert.ok(file.chunkCount >= 1);

  const hits = await srv.files.searchChunks('harbour festival', 5, auth.user.id);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'notes.md');
});

test('identical content is stored once', async () => {
  const body = 'Same bytes, different name.';
  const first = await upload('one.txt', body);
  const second = await upload('two.txt', body);
  assert.equal(first.body.created, true);
  assert.equal(second.body.created, false);
  assert.equal(first.body.file.id, second.body.file.id);
});

test('unsupported and binary files get a clear status instead of silent failure', async () => {
  const unknown = await upload('design.psd', Buffer.from([0x38, 0x42, 0x50, 0x53]));
  assert.equal(unknown.body.file.status, 'unsupported');
  assert.match(unknown.body.file.error, /not supported yet/);

  const fake = await upload('data.txt', Buffer.from([0x48, 0x00, 0x69]));
  const failed = await waitForFile(fake.body.file.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /binary/);
});

test('empty and oversized uploads are refused', async () => {
  const empty = await upload('empty.txt', Buffer.alloc(0));
  assert.equal(empty.status, 400);
  const big = await upload('big.txt', Buffer.alloc(25 * 1024 * 1024 + 1, 0x61));
  assert.equal(big.status, 413);
});

test('deleting a file removes its chunks from search', async () => {
  const up = await upload('gone.txt', 'The quetzal migrates every spring.');
  await waitForFile(up.body.file.id);
  assert.equal((await srv.files.searchChunks('quetzal', 5, auth.user.id)).length, 1);
  const del = await api('DELETE', `/api/v1/files/${up.body.file.id}`);
  assert.equal(del.status, 204);
  assert.equal((await srv.files.searchChunks('quetzal', 5, auth.user.id)).length, 0);
});

test('office documents are read through pandoc when it is installed', async (t) => {
  if (!hasTool('pandoc')) return t.skip('pandoc is not installed');
  const md = path.join(tmp, 'src.md');
  fs.writeFileSync(md, '# Report\n\nThe quarterly kestrel index rose by four percent.\n');
  const docx = path.join(tmp, 'report.docx');
  execFileSync('pandoc', [md, '-o', docx]);
  const up = await upload('report.docx', fs.readFileSync(docx));
  const file = await waitForFile(up.body.file.id);
  assert.equal(file.status, 'ready');
  assert.equal(file.extractor, 'pandoc');
  assert.equal((await srv.files.searchChunks('kestrel', 5, auth.user.id)).length, 1);
});

test('the support report lists each extractor and whether its tool is present', async () => {
  const res = await api('GET', '/api/v1/files/support');
  const pdf = res.body.extractors.find((e) => e.extractor === 'pdf');
  assert.deepEqual(pdf.requires, ['pdftotext']);
  assert.equal(typeof pdf.available, 'boolean');
  assert.equal(res.body.extractors.find((e) => e.extractor === 'text').available, true);
});

// ----- retrieval in chat -----

test('a chat reply cites the file excerpts it was grounded on', async () => {
  const up = await upload('lighthouse.txt', 'The lighthouse keeper logs the tide every dawn.');
  await waitForFile(up.body.file.id);
  const conv = (await api('POST', '/api/v1/conversations', {})).body;
  const res = await fetch(`${base}/api/v1/chat/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversationId: conv.id, content: 'who logs the tide?', mode: 'local' }),
  });
  const text = await res.text();
  const meta = JSON.parse(text.split('\n').find((l) => l.startsWith('data:') && l.includes('"meta"')).slice(5));
  assert.equal(meta.sources.length, 1);
  assert.equal(meta.sources[0].name, 'lighthouse.txt');

  const { body } = await api('GET', `/api/v1/conversations/${conv.id}`);
  const reply = body.messages.find((m) => m.role === 'assistant');
  assert.equal(reply.sources[0].locator, 'document');
});

// ----- memories -----

test('memories are user-controlled: add, list, delete, and validated', async () => {
  const add = await api('POST', '/api/v1/memories', { content: '  Prefers   metric units. ' });
  assert.equal(add.status, 201);
  assert.equal(add.body.content, 'Prefers metric units.');

  const list = await api('GET', '/api/v1/memories');
  assert.ok(list.body.memories.some((m) => m.id === add.body.id));

  const tooLong = await api('POST', '/api/v1/memories', { content: 'x'.repeat(501) });
  assert.equal(tooLong.status, 413);
  const empty = await api('POST', '/api/v1/memories', { content: '   ' });
  assert.equal(empty.status, 400);

  assert.equal((await api('DELETE', `/api/v1/memories/${add.body.id}`)).status, 204);
});

test('saved memories reach the model as context', async () => {
  srv.memories.add('Lives in Kochi.', auth.user.id);
  const ctx = await srv.chat.context.build('anything', auth.user.id);
  const sys = ctx.messages.find((m) => m.content.includes('Facts the user asked you to remember'));
  assert.ok(sys && sys.content.includes('Lives in Kochi.'));
});

// ----- backup -----

test('a backup is a restorable database snapshot', async () => {
  const conv = (await api('POST', '/api/v1/conversations', { title: 'Backed up chat' })).body;
  const res = await api('POST', '/api/v1/admin/backup');
  assert.equal(res.status, 201);
  assert.ok(res.body.bytes > 0);
  const backupPath = path.join(tmp, 'backups', res.body.file);
  assert.ok(fs.existsSync(backupPath));

  const { openDatabase } = await import('../server/src/db.js');
  const copy = openDatabase(backupPath);
  const row = copy.prepare('SELECT title FROM conversations WHERE id = ?').get(conv.id);
  copy.close();
  assert.equal(row.title, 'Backed up chat');
});
