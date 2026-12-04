/**
 * HTTP application: versioned JSON API (/api/v1), SSE chat streaming, and
 * static serving of the web workspace. Built on node:http so the core has no
 * framework dependency; the route table is small enough to read in one place.
 *
 * Every route except the few public ones runs as a signed-in user. Handlers receive
 * that user and pass its id to the services, which return only that user's data.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { ConversationRepository } from '../modules/conversations/repository.js';
import { ChatService } from '../modules/chat/chat-service.js';
import { MAX_FILE_BYTES } from '../modules/files/files-service.js';
import { describeSupport } from '../modules/files/extract.js';
import { MAX_MEMORY_CHARS } from '../modules/memory/repository.js';
import { AuthError, SESSION_DAYS } from '../modules/auth/accounts.js';
import { listBackups, stageRestore } from '../restore.js';
import { costOf } from '../modules/usage/pricing.js';
import { compareModels } from '../modules/compare/compare.js';

const MAX_BODY_BYTES = 256 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
// Reachable without a session. Everything else under /api requires one.
const PUBLIC = new Set(['/api/v1/health', '/api/v1/auth/status', '/api/v1/auth/setup', '/api/v1/auth/login']);

export function createApp({
  db, gateway, files, memories, context = null, research, agents, workspace, accounts,
  cipher = null, webDir, backupDir, dbFile = null, idleLockMinutes = 0,
  dbKey = null, pricing = {}, currency = 'USD', providerService = null,
}) {
  const repo = new ConversationRepository(db);
  const chat = new ChatService({ repo, gateway, context });

  const routes = [
    ['GET', /^\/api\/v1\/health$/, () => ({
      status: 'ok', version: '0.4.0', time: new Date().toISOString(), idleLockMinutes,
    })],
    ['GET', /^\/api\/v1\/security$/, () => ({
      accounts: true,
      sessionDays: SESSION_DAYS,
      encryptionAtRest: Boolean(cipher),
      // Encrypted with SQLCipher when NOVA_DB_KEY is set. Originals and backups are encrypted when a cipher key is set.
      databaseEncrypted: Boolean(dbKey),
    })],

    ['GET', /^\/api\/v1\/auth\/status$/, (_p, _b, _q, user) => ({
      setupRequired: !accounts.hasUsers(),
      user: user ?? null,
    })],
    ['POST', /^\/api\/v1\/auth\/setup$/, async (_p, body) => {
      // Only while no account exists. The first account is an admin and claims legacy data.
      if (accounts.hasUsers()) throw new AuthError('Setup is already complete. Sign in instead.', 409);
      await accounts.createUser({ username: body.username, password: body.password, role: 'admin' });
      return { status: 201, body: await accounts.login(body.username, body.password) };
    }],
    ['POST', /^\/api\/v1\/auth\/login$/, async (_p, body) => accounts.login(body.username, body.password)],
    ['POST', /^\/api\/v1\/auth\/logout$/, (_p, _b, _q, _user, token) => {
      accounts.revoke(token);
      return { status: 204 };
    }],
    ['GET', /^\/api\/v1\/auth\/me$/, (_p, _b, _q, user) => ({ user })],

    ['GET', /^\/api\/v1\/models$/, () => ({ models: gateway.listModels(), currency })],

    ['GET', /^\/api\/v1\/research\/search$/, async (_p, _b, q) => ({ results: await research.search(q.get('q') ?? '') })],
    ['POST', /^\/api\/v1\/research\/sources$/, async (_p, body, _q, user) => {
      const { file, created } = await research.addUrl(String(body.url ?? ''), user.id);
      return { status: created ? 201 : 200, body: { file, created } };
    }],

    ['GET', /^\/api\/v1\/agent-runs$/, (_p, _b, _q, user) => ({ runs: agents.list(user.id) })],
    ['POST', /^\/api\/v1\/agent-runs$/, (_p, body, _q, user) => ({
      status: 202,
      body: agents.start({ goal: body.goal, mode: body.mode, model: body.model }, user.id),
    })],
    ['GET', /^\/api\/v1\/agent-runs\/([\w-]+)$/, ([id], _b, _q, user) => {
      const run = agents.get(id, user.id);
      return run ? { run } : notFound();
    }],
    ['POST', /^\/api\/v1\/agent-runs\/([\w-]+)\/decision$/, ([id], body, _q, user) => ({
      run: agents.decide(id, body.approve === true, user.id),
    })],

    ['GET', /^\/api\/v1\/code\/repos$/, (_p, _b, _q, user) => ({ repos: workspace.list(user.id), enabled: workspace.enabled })],
    ['POST', /^\/api\/v1\/code\/repos$/, async (_p, body, _q, user) => ({
      status: 201,
      body: await workspace.register(body.path, user.id),
    })],
    ['GET', /^\/api\/v1\/code\/repos\/([\w-]+)\/status$/, async ([id], _b, _q, user) => ({ status: await workspace.status(id, user.id) })],
    ['GET', /^\/api\/v1\/code\/repos\/([\w-]+)\/diff$/, async ([id], _b, _q, user) => ({ diff: await workspace.diff(id, user.id) })],

    ['GET', /^\/api\/v1\/files$/, (_p, _b, _q, user) => ({ files: files.list(user.id) })],
    ['GET', /^\/api\/v1\/files\/support$/, () => ({ extractors: describeSupport() })],
    ['GET', /^\/api\/v1\/files\/([\w-]+)$/, ([id], _b, _q, user) => {
      const f = files.get(id, user.id);
      return f ? { file: f } : notFound();
    }],
    ['DELETE', /^\/api\/v1\/files\/([\w-]+)$/, ([id], _b, _q, user) => (files.delete(id, user.id) ? { status: 204 } : notFound())],

    ['GET', /^\/api\/v1\/memories$/, (_p, _b, _q, user) => ({ memories: memories.list(user.id) })],
    ['POST', /^\/api\/v1\/memories$/, (_p, body, _q, user) => {
      if (typeof body.content !== 'string') {
        return { status: 400, body: { error: `Send { "content": "..." } (max ${MAX_MEMORY_CHARS} characters).` } };
      }
      return { status: 201, body: memories.add(body.content, user.id) };
    }],
    ['DELETE', /^\/api\/v1\/memories\/([\w-]+)$/, ([id], _b, _q, user) => (memories.delete(id, user.id) ? { status: 204 } : notFound())],

    ['GET', /^\/api\/v1\/conversations$/, (_p, _b, q, user) => {
      if (q.get('q')) return { conversations: repo.search(q.get('q'), user.id) };
      return { conversations: repo.list({ userId: user.id, includeArchived: q.get('archived') === '1' }) };
    }],
    ['POST', /^\/api\/v1\/conversations$/, (_p, body, _q, user) => {
      const c = repo.create({
        userId: user.id,
        title: typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : undefined,
        mode: ['auto', 'cloud', 'local'].includes(body.mode) ? body.mode : 'auto',
        model: typeof body.model === 'string' ? body.model : null,
      });
      return { status: 201, body: c };
    }],
    ['GET', /^\/api\/v1\/conversations\/([\w-]+)$/, ([id], _b, _q, user) => {
      const c = repo.get(id, user.id);
      if (!c) return notFound();
      return { conversation: c, messages: repo.messages(id) };
    }],
    ['POST', /^\/api\/v1\/conversations\/([\w-]+)\/branch$/, ([id], body, _q, user) => {
      // A branch copies stored messages, so wait until no reply is still being written.
      if (chat.isBusy(id)) return { status: 409, body: { error: 'Wait for the reply to finish before branching.' } };
      const copy = repo.branch({ sourceId: id, messageId: String(body.messageId ?? ''), userId: user.id });
      return copy ? { status: 201, body: copy } : notFound();
    }],
    ['PATCH', /^\/api\/v1\/conversations\/([\w-]+)$/, ([id], body, _q, user) => {
      if (!repo.get(id, user.id)) return notFound();
      const patch = {};
      if (typeof body.title === 'string') patch.title = body.title.trim().slice(0, 200) || 'Untitled';
      for (const k of ['pinned', 'archived']) if (typeof body[k] === 'boolean') patch[k] = body[k];
      if (['auto', 'cloud', 'local'].includes(body.mode)) patch.mode = body.mode;
      if (typeof body.model === 'string' || body.model === null) patch.model = body.model;
      return { conversation: repo.update(id, patch) };
    }],
    ['DELETE', /^\/api\/v1\/conversations\/([\w-]+)$/, ([id], _b, _q, user) => {
      return repo.delete(id, user.id) ? { status: 204 } : notFound();
    }],

    ['POST', /^\/api\/v1\/chat\/streams\/([\w-]+)\/stop$/, ([streamId], _b, _q, user) => {
      return chat.stop(streamId, user.id) ? { status: 202, body: { stopping: true } } : { status: 404, body: { error: 'Stream not active' } };
    }],

    // Administration: accounts, backups and restore. Administrators only.
    ['GET', /^\/api\/v1\/admin\/users$/, (_p, _b, _q, user) => requireAdmin(user) ?? { users: accounts.listUsers() }],
    ['POST', /^\/api\/v1\/admin\/users$/, async (_p, body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      const created = await accounts.createUser({
        username: body.username, password: body.password, role: body.role === 'admin' ? 'admin' : 'user',
      });
      return { status: 201, body: created };
    }],

    ['GET', /^\/api\/v1\/admin\/usage$/, (_p, _b, _q, user) => requireAdmin(user) ?? {
      currency,
      usage: repo.usageSummary().map((u) => ({
        ...u,
        cost: costOf(pricing, u.model, u.input_tokens, u.output_tokens),
      })),
      note: 'Totals across all accounts. Costs are estimates from NOVA_PRICING; a model with no price shows no cost.',
    }],

    // Model providers: administrators add OpenAI-compatible endpoints and choose their models.
    ['GET', /^\/api\/v1\/admin\/providers$/, (_p, _b, _q, user) => requireAdmin(user) ?? { providers: providerService.list() }],
    ['POST', /^\/api\/v1\/admin\/providers\/discover$/, async (_p, body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      return { models: await providerService.discover({ baseUrl: body.baseUrl, apiKey: body.apiKey }) };
    }],
    ['POST', /^\/api\/v1\/admin\/providers$/, (_p, body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      return { status: 201, body: providerService.add(body) };
    }],
    ['GET', /^\/api\/v1\/admin\/providers\/([\w-]+)\/models$/, async ([id], _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      const models = await providerService.discoverStored(id);
      return models ? { models } : notFound();
    }],
    ['PATCH', /^\/api\/v1\/admin\/providers\/([\w-]+)$/, ([id], body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      const updated = providerService.update(id, body);
      return updated ? { provider: updated } : notFound();
    }],
    ['DELETE', /^\/api\/v1\/admin\/providers\/([\w-]+)$/, ([id], _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      return providerService.remove(id) ? { status: 204 } : notFound();
    }],
    ['POST', /^\/api\/v1\/admin\/providers\/test$/, async (_p, body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      if (typeof body.model !== 'string' || !body.model) return { status: 400, body: { error: 'Choose a model to test.' } };
      return providerService.testModel(body.model);
    }],

    ['POST', /^\/api\/v1\/admin\/reindex$/, (_p, _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      return { status: 202, body: { queued: files.reindexStale() } };
    }],

    ['POST', /^\/api\/v1\/compare$/, async (_p, body) => ({
      results: await compareModels({ gateway, repo, prices: pricing, currency }, body),
    })],

    ['POST', /^\/api\/v1\/admin\/backup$/, (_p, _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      // Consistent online snapshot. With a key configured it is written encrypted (.db.enc).
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const plain = path.join(backupDir, `nova-${stamp}.db`);
      db.exec(`VACUUM INTO '${plain.replace(/'/g, "''")}'`);
      let target = plain;
      if (cipher) {
        target = `${plain}.enc`;
        fs.writeFileSync(target, cipher.encrypt(fs.readFileSync(plain)), { mode: 0o600 });
        fs.rmSync(plain, { force: true });
      }
      return { status: 201, body: { file: path.basename(target), bytes: fs.statSync(target).size, encrypted: Boolean(cipher) } };
    }],
    ['GET', /^\/api\/v1\/admin\/backups$/, (_p, _b, _q, user) => requireAdmin(user) ?? { backups: listBackups(backupDir) }],
    ['GET', /^\/api\/v1\/admin\/restore$/, (_p, _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      return { pending: Boolean(dbFile) && dbFile !== ':memory:' && fs.existsSync(`${dbFile}.restore-tmp`) };
    }],
    ['POST', /^\/api\/v1\/admin\/restore$/, (_p, body, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      if (!dbFile || dbFile === ':memory:') return { status: 400, body: { error: 'Restore needs a database file.' } };
      // Destructive, so the administrator must type RESTORE. The name must be one of our backups.
      if (body.confirm !== 'RESTORE') return { status: 400, body: { error: 'Type RESTORE to confirm.' } };
      if (typeof body.name !== 'string' || !listBackups(backupDir).some((b) => b.name === body.name)) {
        return notFound();
      }
      stageRestore({ backupFile: path.join(backupDir, body.name), dbFile, cipher, dbKey });
      return {
        status: 202,
        body: {
          staged: true,
          restartRequired: true,
          message: 'The restore is verified and staged. Restart Nova to apply it. Changes made after this point are not in the restored data.',
        },
      };
    }],
    ['DELETE', /^\/api\/v1\/admin\/restore$/, (_p, _b, _q, user) => {
      const denied = requireAdmin(user);
      if (denied) return denied;
      if (dbFile && dbFile !== ':memory:') fs.rmSync(`${dbFile}.restore-tmp`, { force: true });
      return { status: 204 };
    }],
  ];

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      applySecurityHeaders(res);

      let user = null;
      let token = null;
      if (url.pathname.startsWith('/api/')) {
        token = bearer(req.headers.authorization);
        user = accounts.userForToken(token);
        if (!user && !PUBLIC.has(url.pathname)) {
          return sendJson(res, 401, { error: 'Sign in to continue.' });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/chat/stream') {
        const body = await readJson(req);
        return streamChat(req, res, chat, body, user);
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/files') {
        const name = req.headers['x-filename'] ? decodeURIComponent(String(req.headers['x-filename'])) : 'upload';
        const buffer = await readRaw(req, MAX_FILE_BYTES);
        const { file, created } = files.upload({ name, buffer, userId: user.id });
        return sendJson(res, created ? 201 : 200, { file, created });
      }

      if (url.pathname.startsWith('/api/')) {
        for (const [method, pattern, handler] of routes) {
          if (req.method !== method) continue;
          const m = url.pathname.match(pattern);
          if (!m) continue;
          const body = method === 'POST' || method === 'PATCH' ? await readJson(req) : {};
          const out = await handler(m.slice(1), body, url.searchParams, user, token);
          return sendResult(res, out);
        }
        return sendJson(res, 404, { error: 'Not found' });
      }

      return serveStatic(webDir, url.pathname, res);
    } catch (err) {
      const status = err.status ?? 500;
      sendJson(res, status, { error: status === 500 ? 'Internal error' : err.message });
      if (status === 500) console.error(err);
    }
  });

  return { server, repo, chat };
}

function requireAdmin(user) {
  return user.role === 'admin' ? null : { status: 403, body: { error: 'Only an administrator can do that.' } };
}

function streamChat(req, res, chat, body, user) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
  let finished = false;
  const write = (ev) => {
    if (!res.writableEnded) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
  };
  let currentStreamId = null;
  // If the client disconnects before the reply finishes, stop generation so the
  // partial text is saved. Listen on the response: its 'close' signals a dropped
  // connection, whereas the request's 'close' can fire once the body is read.
  res.on('close', () => {
    if (!finished && currentStreamId) chat.stop(currentStreamId, user.id);
  });

  chat
    .run(
      {
        conversationId: body.conversationId,
        content: body.content ?? '',
        model: typeof body.model === 'string' ? body.model : undefined,
        mode: ['auto', 'cloud', 'local'].includes(body.mode) ? body.mode : undefined,
        action: ['edit', 'regenerate'].includes(body.action) ? body.action : undefined,
        messageId: typeof body.messageId === 'string' ? body.messageId : undefined,
      },
      (ev) => {
        if (ev.streamId) currentStreamId = ev.streamId;
        write(ev);
      },
      user.id,
    )
    .catch((err) => {
      write({ type: 'error', code: err.code ?? 'bad_request', message: err.message });
    })
    .finally(() => {
      finished = true;
      if (!res.writableEnded) res.end();
    });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JSON body must be an object');
    }
    return parsed;
  } catch (err) {
    throw Object.assign(new Error(`Invalid JSON: ${err.message}`), { status: 400 });
  }
}

/** Read a raw request body up to `max` bytes. */
async function readRaw(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw Object.assign(new Error(`File exceeds ${Math.round(max / 1024 / 1024)} MB.`), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

function bearer(header) {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  return m ? m[1] : null;
}

function notFound() {
  return { status: 404, body: { error: 'Not found' } };
}

function sendResult(res, out) {
  if (out && out.status === 204) {
    res.writeHead(204).end();
    return;
  }
  // Handlers either return a plain payload (200) or { status, body } to set a code.
  // Only a numeric `status` is a wrapper, so payload fields named `status` are safe.
  const wrapped = out && typeof out.status === 'number';
  const status = wrapped ? out.status : 200;
  const body = wrapped ? out.body : out;
  sendJson(res, status, body);
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  );
}

function serveStatic(webDir, pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(webDir, rel);
  // Prevent path traversal: the resolved file must stay inside webDir.
  if (!file.startsWith(path.resolve(webDir) + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  });
}
