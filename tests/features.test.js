import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { openDatabase } from '../server/src/db.js';
import { FilesService } from '../server/src/modules/files/files-service.js';
import { ConversationRepository } from '../server/src/modules/conversations/repository.js';
import { MemoryRepository } from '../server/src/modules/memory/repository.js';
import { ResearchService, ResearchError, isPrivateAddress } from '../server/src/modules/research/research.js';
import { AgentService, createToolRegistry, parseAction } from '../server/src/modules/agents/agent.js';
import { CodeWorkspace, WorkspaceError } from '../server/src/modules/code/workspace.js';
import { ModelGateway } from '../server/src/gateway/gateway.js';
import { createCipher, Cipher, CipherError, isEncrypted } from '../server/src/security/cipher.js';
import { restoreBackup, RestoreError } from '../server/src/restore.js';
import { HashNgramEmbedder, OllamaEmbedder, createEmbedder } from '../server/src/modules/knowledge/embeddings.js';
import { hasTool, transcriberCommand } from '../server/src/modules/files/extract.js';
import { buildServer } from '../server/src/index.js';
import { ownerIn, signIn } from './helpers.js';

const OWNER = 'owner-1';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nova-feat-'));
const webDir = path.resolve(new URL('..', import.meta.url).pathname, 'web');
const PY_HAS_ZIP = (() => { try { execFileSync('python3', ['-c', 'import zipfile'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function mkdir(name) {
  const d = path.join(tmp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/** Fresh in-memory database plus a file service writing into a temp folder. */
function fixture({ cipher = null, embedder = null } = {}) {
  const db = openDatabase(':memory:');
  ownerIn(db, OWNER);
  const files = new FilesService({ db, storageDir: mkdir(`store-${Math.random().toString(36).slice(2)}`), cipher, embedder });
  return { db, files };
}

function writeScript(name, body) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return p;
}

/** A model that replies with a fixed script, one reply per call. */
function scriptedGateway(replies) {
  let i = 0;
  const adapter = {
    id: 'script',
    kind: 'local',
    models: [{ id: 'script-1', capabilities: ['text', 'streaming'] }],
    async *stream() {
      const r = replies[Math.min(i++, replies.length - 1)];
      yield { type: 'delta', text: r };
      yield { type: 'done', usage: null, finishReason: 'stop' };
    },
  };
  return new ModelGateway([adapter]);
}

async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

// ----- encryption at rest -----

test('encryption round-trips, rejects a wrong key, and detects tampering', () => {
  const key = createCipher('ab'.repeat(32));
  const other = new Cipher(Buffer.alloc(32, 1));
  const sealed = key.encrypt(Buffer.from('secret text'));
  assert.equal(isEncrypted(sealed), true);
  assert.ok(!sealed.includes('secret text'));
  assert.equal(key.decrypt(sealed).toString(), 'secret text');
  assert.throws(() => other.decrypt(sealed), CipherError);
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => key.decrypt(tampered), /modified|wrong key/);
});

test('a malformed encryption key is refused at startup', () => {
  assert.throws(() => createCipher('not-a-key'), CipherError);
  assert.equal(createCipher(null), null);
});

test('with a key, stored originals are encrypted at rest and still searchable', async () => {
  const { db, files } = fixture({ cipher: createCipher('cd'.repeat(32)) });
  const { file } = files.upload({ userId: OWNER, name: 'diary.txt', buffer: Buffer.from('The heron returns every March to the marsh.') });
  await files.whenIdle();
  const onDisk = fs.readFileSync(file.storagePath ?? files.getRow(file.id).storage_path);
  assert.equal(isEncrypted(onDisk), true);
  assert.ok(!onDisk.includes('heron'));
  assert.equal(files.get(file.id, OWNER).status, 'ready');
  assert.equal(files.get(file.id, OWNER).encrypted, true);
  assert.equal((await files.searchChunks('heron', 5, OWNER)).length, 1);
  db.close();
});

test('restore decrypts an encrypted backup and refuses the wrong key or a non-Nova file', async () => {
  const key = createCipher('ef'.repeat(32));
  const srcDb = openDatabase(path.join(mkdir('restore-src'), 'nova.db'));
  new ConversationRepository(srcDb).create({ userId: ownerIn(srcDb, OWNER), title: 'Kept after restore' });
  const plain = path.join(mkdir('restore-out'), 'snapshot.db');
  srcDb.exec(`VACUUM INTO '${plain}'`);
  srcDb.close();
  const backup = path.join(path.dirname(plain), 'snapshot.db.enc');
  fs.writeFileSync(backup, key.encrypt(fs.readFileSync(plain)));

  const live = path.join(mkdir('restore-live'), 'nova.db');
  fs.writeFileSync(live, 'previous contents');
  assert.throws(() => restoreBackup({ backupFile: backup, dbFile: live, cipher: null }), RestoreError);
  assert.throws(() => restoreBackup({ backupFile: backup, dbFile: live, cipher: new Cipher(Buffer.alloc(32, 7)) }), RestoreError);
  assert.equal(fs.readFileSync(live, 'utf8'), 'previous contents', 'live data untouched by failed restores');

  const result = restoreBackup({ backupFile: backup, dbFile: live, cipher: key });
  assert.ok(result.keptPrevious && fs.existsSync(result.keptPrevious), 'previous database is kept, not deleted');
  const restored = openDatabase(live);
  assert.equal(restored.prepare("SELECT title FROM conversations").get().title, 'Kept after restore');
  restored.close();

  const junk = path.join(mkdir('restore-junk'), 'junk.db');
  fs.writeFileSync(junk, 'not a database at all');
  assert.throws(() => restoreBackup({ backupFile: junk, dbFile: live, cipher: null }), RestoreError);
});

// ----- semantic retrieval -----

test('hashed embeddings rank related text above unrelated text and ignore stopwords', async () => {
  const e = new HashNgramEmbedder();
  const [q, related, unrelated] = await e.embed(['who logs the tide', 'the keeper logs the tide each dawn', 'the quarterly kestrel index rose']);
  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  assert.ok(dot(q, related) > dot(q, unrelated));
  assert.ok(dot(q, related) > e.minScore);
});

test('semantic results are stored per chunk and removed with the file', async () => {
  const { db, files } = fixture({ embedder: new HashNgramEmbedder() });
  const { file } = files.upload({ userId: OWNER, name: 'tides.txt', buffer: Buffer.from('The lighthouse keeper logs the tide every dawn.') });
  await files.whenIdle();
  const count = db.prepare('SELECT COUNT(*) AS n FROM chunk_embeddings').get().n;
  assert.ok(count >= 1);
  assert.equal(await files.backfillEmbeddings(), 0, 'nothing left to embed after indexing');
  assert.equal(files.delete(file.id, OWNER), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chunk_embeddings').get().n, 0);
  db.close();
});

test('an Ollama embedding model is used when NOVA_EMBED_MODEL is set', async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    const input = JSON.parse(init.body).input;
    return new Response(JSON.stringify({ embeddings: input.map((t) => [t.length, 1, 0]) }), { status: 200 });
  };
  try {
    const e = createEmbedder({ NOVA_EMBED_MODEL: 'nomic-embed-text', OLLAMA_BASE_URL: 'http://ollama.test' });
    assert.ok(e instanceof OllamaEmbedder);
    const [v] = await e.embed(['hello']);
    assert.equal(seen[0].url, 'http://ollama.test/api/embed');
    assert.equal(seen[0].body.model, 'nomic-embed-text');
    assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-5, 'vectors are normalized');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ----- office documents, archives, code -----

test('xlsx and pptx files are read cell by cell and slide by slide', async (t) => {
  if (!PY_HAS_ZIP || !hasTool('unzip')) return t.skip('python3 zipfile or unzip not available');
  const script = writeScript('mkoffice.py', '');
  fs.writeFileSync(script, `import zipfile, sys
z = zipfile.ZipFile(sys.argv[1] + '/budget.xlsx', 'w')
z.writestr('xl/workbook.xml', '<workbook><sheets><sheet name="Budget" sheetId="1"/></sheets></workbook>')
z.writestr('xl/sharedStrings.xml', '<sst><si><t>Rent</t></si><si><t>Coffee &amp; tea</t></si></sst>')
z.writestr('xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1200</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="inlineStr"><is><t>sixty</t></is></c></row></sheetData></worksheet>')
z.close()
p = zipfile.ZipFile(sys.argv[1] + '/deck.pptx', 'w')
p.writestr('ppt/slides/slide1.xml', '<p:sld><a:p><a:r><a:t>Quarterly kestrel review</a:t></a:r></a:p></p:sld>')
p.close()
`);
  execFileSync('python3', [script, tmp]);
  const { db, files } = fixture();
  const x = files.upload({ userId: OWNER, name: 'budget.xlsx', buffer: fs.readFileSync(path.join(tmp, 'budget.xlsx')) }).file;
  const p = files.upload({ userId: OWNER, name: 'deck.pptx', buffer: fs.readFileSync(path.join(tmp, 'deck.pptx')) }).file;
  await files.whenIdle();
  assert.equal(files.get(x.id, OWNER).status, 'ready');
  assert.equal(files.get(x.id, OWNER).extractor, 'office');
  assert.equal(files.get(p.id, OWNER).status, 'ready');
  const coffee = await files.searchChunks('coffee tea', 5, OWNER);
  assert.match(coffee[0].text, /Coffee & tea \| sixty/);
  assert.equal(coffee[0].locator, 'sheet Budget');
  const slide = await files.searchChunks('kestrel', 5, OWNER);
  assert.equal(slide[0].locator, 'slide 1');
  db.close();
});

test('zip and tar archives are listed and their small text members are read', async (t) => {
  if (!hasTool('zip') || !hasTool('tar')) return t.skip('zip or tar not available');
  const dir = mkdir('archive-src');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'The vineyard harvest is in October.');
  fs.writeFileSync(path.join(dir, 'image.bin'), Buffer.from([0, 1, 2, 3]));
  execFileSync('zip', ['-q', path.join(tmp, 'bundle.zip'), 'notes.txt', 'image.bin'], { cwd: dir });
  execFileSync('tar', ['-cf', path.join(tmp, 'bundle.tar'), '-C', dir, 'notes.txt']);
  const { db, files } = fixture();
  const z = files.upload({ userId: OWNER, name: 'bundle.zip', buffer: fs.readFileSync(path.join(tmp, 'bundle.zip')) }).file;
  const tr = files.upload({ userId: OWNER, name: 'bundle.tar', buffer: fs.readFileSync(path.join(tmp, 'bundle.tar')) }).file;
  await files.whenIdle();
  assert.equal(files.get(z.id, OWNER).status, 'ready');
  assert.equal(files.get(tr.id, OWNER).status, 'ready');
  const hit = await files.searchChunks('vineyard harvest', 5, OWNER);
  assert.ok(hit.some((h) => h.locator === 'entry notes.txt'));
  const listing = await files.searchChunks('image.bin', 5, OWNER);
  assert.ok(listing.some((h) => h.locator === 'listing'));
  db.close();
});

test('audio is transcribed through the configured command, and explains what is missing otherwise', async (t) => {
  if (!hasTool('ffmpeg')) return t.skip('ffmpeg not available');
  const wav = path.join(tmp, 'tone.wav');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', wav]);
  const { db, files } = fixture();
  const before = transcriberCommand();
  delete process.env.NOVA_TRANSCRIBE_CMD;
  try {
    const missing = files.upload({ userId: OWNER, name: 'memo.wav', buffer: fs.readFileSync(wav) }).file;
    await files.whenIdle();
    assert.equal(files.get(missing.id, OWNER).status, 'failed');
    assert.match(files.get(missing.id, OWNER).error, /speech-to-text engine/);

    process.env.NOVA_TRANSCRIBE_CMD = writeScript('fake-transcriber.sh', 'echo "the meeting moved to Thursday"');
    const ok = files.upload({ userId: OWNER, name: 'memo-2.wav', buffer: Buffer.concat([fs.readFileSync(wav), Buffer.from([1])]) }).file;
    await files.whenIdle();
    assert.equal(files.get(ok.id, OWNER).status, 'ready');
    assert.equal(files.get(ok.id, OWNER).extractor, 'media');
    assert.equal((await files.searchChunks('meeting Thursday', 5, OWNER))[0].locator, 'transcript');
  } finally {
    if (before) process.env.NOVA_TRANSCRIBE_CMD = before; else delete process.env.NOVA_TRANSCRIBE_CMD;
    db.close();
  }
});

test('the code workspace indexes a repository, keeps paths inside the root, and reports git state read-only', async (t) => {
  if (!hasTool('git')) return t.skip('git not available');
  const root = mkdir('workspace');
  const repo = path.join(root, 'project');
  fs.mkdirSync(path.join(repo, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'parser.js'), 'export function parseTideTable() { return "tide table"; }\n');
  fs.writeFileSync(path.join(repo, 'README.md'), '# Project\n\nTide tables for harbours.\n');
  fs.writeFileSync(path.join(repo, 'node_modules', 'skip-me.js'), 'export const ignored = 1;\n');
  fs.symlinkSync('/etc/hostname', path.join(repo, 'link.txt'));
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
  git('init', '-q');
  git('add', 'parser.js', 'README.md');
  git('commit', '-q', '-m', 'init');
  fs.writeFileSync(path.join(repo, 'parser.js'), 'export function parseTideTable() { return "changed"; }\n');

  const { db, files } = fixture();
  const ws = new CodeWorkspace({ db, files, root });
  const reg = await ws.register('project', OWNER);
  await files.whenIdle();
  assert.equal(reg.relativePath, 'project');
  assert.equal(reg.indexed.added, 2, 'source and docs are indexed');
  assert.ok(reg.indexed.skipped >= 1, 'the symlink is skipped');
  assert.ok(!files.list(OWNER).some((f) => f.name === 'skip-me.js'), 'node_modules is not indexed');

  const hit = (await files.searchChunks('tide table parser', 5, OWNER))[0];
  assert.equal(hit.name, 'parser.js');
  const row = files.list(OWNER).find((f) => f.name === 'parser.js');
  assert.equal(row.sourceUrl, 'workspace:project/parser.js');

  assert.throws(() => ws.resolveRepoPath('..'), (e) => e instanceof WorkspaceError && e.status === 403);
  assert.throws(() => ws.resolveRepoPath('../../etc'), (e) => e instanceof WorkspaceError && e.status === 403);
  // A symlink inside the root that points outside it must be refused too.
  fs.symlinkSync('/etc', path.join(root, 'escape-link'));
  assert.throws(() => ws.resolveRepoPath('escape-link'), (e) => e instanceof WorkspaceError && e.status === 403);

  const status = await ws.status(reg.id, OWNER);
  assert.match(status, /M parser\.js/);
  const diff = await ws.diff(reg.id, OWNER);
  assert.match(diff, /-.*tide table/);
  assert.match(diff, /\+.*changed/);
  db.close();
});

test('the code workspace is disabled without NOVA_WORKSPACE_ROOT', async () => {
  const { db, files } = fixture();
  const ws = new CodeWorkspace({ db, files, root: null });
  assert.equal(ws.enabled, false);
  assert.throws(() => ws.resolveRepoPath('.'), (e) => e.status === 403);
  db.close();
});

// ----- research -----

test('private, loopback, metadata and credential-bearing addresses are refused by default', async () => {
  const { db, files } = fixture();
  const research = new ResearchService({ files, lookup: async () => ['93.184.216.34'] });
  for (const bad of ['http://127.0.0.1/', 'http://10.1.2.3/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://user:pw@example.com/', 'file:///etc/passwd', 'ftp://example.com/']) {
    await assert.rejects(research.assertSafeUrl(bad), ResearchError, bad);
  }
  const rebound = new ResearchService({ files, lookup: async () => ['192.168.0.9'] });
  await assert.rejects(rebound.assertSafeUrl('http://intranet.example/'), /private network/);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('::ffff:10.0.0.1'), true);
  db.close();
});

test('pages are fetched with redirects checked, stored with their source URL, and searchable', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/article' }).end();
    } else if (req.url === '/article') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Migrating Bats</title></head><body><script>x()</script><p>Bats navigate with echolocation at night.</p></body></html>');
    } else if (req.url === '/binary') {
      res.writeHead(200, { 'content-type': 'image/png' }).end('x');
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const { db, files } = fixture();
  const research = new ResearchService({ files, allowPrivate: true });
  try {
    const { file, created } = await research.addUrl(`${base}/redirect`, OWNER);
    assert.equal(created, true);
    assert.equal(file.sourceUrl, `${base}/article`, 'the final URL is recorded');
    await files.whenIdle();
    assert.equal(files.get(file.id, OWNER).status, 'ready');
    assert.equal((await files.searchChunks('echolocation bats', 5, OWNER))[0].name, 'Migrating Bats.html');
    await assert.rejects(research.addUrl(`${base}/binary`, OWNER), (e) => e.status === 415);
    await assert.rejects(research.addUrl(`${base}/missing`, OWNER), (e) => e.status === 502);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
  }
});

test('web search uses the configured SearXNG-style endpoint and is clearly off when unconfigured', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: [{ title: `Hit for ${url.searchParams.get('q')}`, url: 'https://example.org/a', content: 'snippet' }] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { db, files } = fixture();
  try {
    const on = new ResearchService({ files, searchUrl: `http://127.0.0.1:${server.address().port}/search` });
    const results = await on.search('lunar eclipses');
    assert.deepEqual(results, [{ title: 'Hit for lunar eclipses', url: 'https://example.org/a', snippet: 'snippet' }]);
    const off = new ResearchService({ files, searchUrl: null });
    await assert.rejects(off.search('anything'), (e) => e.status === 501);
  } finally {
    await new Promise((r) => server.close(r));
    db.close();
  }
});

// ----- agents -----

test('an agent uses a tool, reads the result, and gives a final answer', async () => {
  const { db, files } = fixture();
  files.upload({ userId: OWNER, name: 'lighthouse.txt', buffer: Buffer.from('The lighthouse keeper logs the tide every dawn.') });
  await files.whenIdle();
  const gateway = scriptedGateway([
    '{"tool":"search_files","input":{"query":"who logs the tide"}}',
    '{"final":"The lighthouse keeper logs the tide."}',
  ]);
  const agents = new AgentService({
    db,
    gateway,
    tools: createToolRegistry({ files, repo: new ConversationRepository(db), memories: new MemoryRepository(db), research: null }),
  });
  const run = agents.start({ goal: 'Who logs the tide?' }, OWNER);
  await agents.whenIdle();
  const done = agents.get(run.id, OWNER);
  assert.equal(done.status, 'completed');
  assert.equal(done.final, 'The lighthouse keeper logs the tide.');
  assert.ok(done.steps.some((s) => s.kind === 'tool' && s.output.includes('lighthouse.txt')));
  db.close();
});

test('consequential actions wait for approval, and a declined action is not executed', async () => {
  const { db, files } = fixture();
  const memories = new MemoryRepository(db);
  const gateway = scriptedGateway([
    '{"tool":"add_memory","input":{"content":"Prefers tea"}}',
    '{"final":"Understood."}',
    '{"tool":"add_memory","input":{"content":"Prefers coffee"}}',
    '{"final":"Noted without saving."}',
  ]);
  const agents = new AgentService({
    db,
    gateway,
    tools: createToolRegistry({ files, repo: new ConversationRepository(db), memories, research: null }),
  });

  const approved = agents.start({ goal: 'Remember my tea preference' }, OWNER);
  await agents.whenIdle();
  assert.equal(agents.get(approved.id, OWNER).status, 'awaiting_approval');
  assert.equal(agents.get(approved.id, OWNER).pending.tool, 'add_memory');
  assert.equal(memories.list(OWNER).length, 0, 'nothing saved before approval');
  agents.decide(approved.id, true, OWNER);
  await agents.whenIdle();
  assert.equal(agents.get(approved.id, OWNER).status, 'completed');
  assert.deepEqual(memories.list(OWNER).map((m) => m.content), ['Prefers tea']);

  const declined = agents.start({ goal: 'Remember my coffee preference' }, OWNER);
  await agents.whenIdle();
  agents.decide(declined.id, false, OWNER);
  await agents.whenIdle();
  assert.equal(agents.get(declined.id, OWNER).status, 'completed');
  assert.deepEqual(memories.list(OWNER).map((m) => m.content), ['Prefers tea'], 'declined call was not executed');
  assert.throws(() => agents.decide(declined.id, true, OWNER), (e) => e.status === 409);
  db.close();
});

test('an agent stops at the step limit instead of looping forever', async () => {
  const { db, files } = fixture();
  const gateway = scriptedGateway(['{"tool":"list_memories","input":{}}']);
  const agents = new AgentService({
    db,
    gateway,
    maxSteps: 3,
    tools: createToolRegistry({ files, repo: new ConversationRepository(db), memories: new MemoryRepository(db), research: null }),
  });
  const run = agents.start({ goal: 'loop' }, OWNER);
  await agents.whenIdle();
  const done = agents.get(run.id, OWNER);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /Stopped after 3 steps/);
  db.close();
});

test('plain-text replies from the model are accepted as the final answer, and bad JSON never runs a tool', () => {
  assert.equal(parseAction('Just an answer.'), null);
  assert.deepEqual(parseAction('{"tool":"list_memories","input":{}}'), { tool: 'list_memories', input: {} });
  assert.deepEqual(parseAction('```json\n{"final":"done"}\n```'), { final: 'done' });
  assert.equal(parseAction('{"tool": 5}'), null);
  assert.equal(parseAction('{broken'), null);
});

// ----- HTTP surface for the new features -----

test('new endpoints expose security status, gated workspace, and clear errors when unconfigured', async () => {
  const srv = buildServer(
    { webDir, providers: {}, backupDir: mkdir('http-backups'), accessToken: null, workspaceRoot: null, encryptionKey: 'aa'.repeat(32) },
    { dbFile: ':memory:', storageDir: mkdir('http-store') },
  );
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const auth = await signIn(srv, base);
  try {
    const sec = await (await fetch(`${base}/api/v1/security`)).json();
    assert.deepEqual(sec, { accounts: true, sessionDays: 7, encryptionAtRest: true, databaseEncrypted: false });
    const repos = await (await fetch(`${base}/api/v1/code/repos`)).json();
    assert.equal(repos.enabled, false);
    const res = await fetch(`${base}/api/v1/research/search?q=x`);
    assert.equal(res.status, 501);
    const created = await fetch(`${base}/api/v1/agent-runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: '' }),
    });
    assert.equal(created.status, 400);

    const backup = await (await fetch(`${base}/api/v1/admin/backup`, { method: 'POST' })).json();
    assert.equal(backup.encrypted, true);
    assert.ok(backup.file.endsWith('.db.enc'));
    assert.ok(isEncrypted(fs.readFileSync(path.join(mkdir('http-backups'), backup.file))));
  } finally {
    auth.restore();
    await new Promise((r) => srv.server.close(r));
    srv.db.close();
  }
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});
