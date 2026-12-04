/**
 * Model providers added from the workspace: an OpenAI-compatible endpoint plus an optional API key.
 *
 * - Only administrators manage providers (the gateway is shared by the whole instance).
 * - A key is stored only encrypted (NOVA_ENCRYPTION_KEY). It is never returned: views carry a hint
 *   of its last four characters.
 * - Models are listed from the provider's own /models endpoint, and the administrator chooses which
 *   to add. Model ids must be unique across providers, because routing is by model id.
 */
import { randomUUID } from 'node:crypto';
import { createOpenAIAdapter } from '../../gateway/adapters/openai.js';

/** Model names that are almost never chat models. Shown, but not pre-selected. */
const NON_CHAT = /embed|whisper|tts|dall-e|moderation|image|transcri|davinci|babbage|realtime|audio/i;
const DISCOVER_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 30_000;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });

/**
 * True for loopback, link-local and private IP addresses. Such endpoints (llama.cpp, LM Studio,
 * a home server) are on the user's own network, so they count as on-device. Names are treated as cloud.
 */
export function isLocalUrl(baseUrl) {
  let host;
  try {
    host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  if (host === 'localhost' || host === '::1') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

export function normalizeBaseUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw bad('Enter a full address such as https://api.openai.com/v1');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw bad('The address must start with https:// (http:// is for servers on your own network).');
  }
  if (url.search || url.hash) throw bad('The address must not contain a query string or fragment.');
  return url.toString().replace(/\/$/, '');
}

function cleanName(raw) {
  const name = String(raw ?? '').trim();
  if (!name || name.length > 60) throw bad('Give the provider a name of up to 60 characters.');
  return name;
}

function cleanKey(raw) {
  const key = String(raw ?? '').trim();
  if (key.length > 500 || /\s/.test(key)) throw bad('That does not look like an API key.');
  return key || null;
}

function cleanModels(list) {
  const out = Array.isArray(list) ? [...new Set(list.map((m) => String(m).trim()).filter(Boolean))] : [];
  if (out.length === 0) throw bad('Choose at least one model.');
  if (out.length > 200) throw bad('Choose at most 200 models.');
  return out;
}

function view(row) {
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    keyHint: row.key_hint,
    models: JSON.parse(row.models_json),
    local: isLocalUrl(row.base_url),
    createdAt: row.created_at,
  };
}

export class ProviderService {
  /**
   * @param {{ db: any, cipher: any, gateway: any }} deps
   */
  constructor({ db, cipher = null, gateway }) {
    this.db = db;
    this.cipher = cipher;
    this.gateway = gateway;
  }

  adapterId(id) {
    return `custom-${id.slice(0, 8)}`;
  }

  list() {
    return this.db.prepare('SELECT * FROM providers ORDER BY created_at').all().map(view);
  }

  get(id) {
    const row = this.row(id);
    return row ? view(row) : null;
  }

  row(id) {
    return this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) ?? null;
  }

  /** Register every stored provider with the gateway. Called at startup. Returns problems, one per skipped provider. */
  loadAll() {
    const skipped = [];
    for (const row of this.db.prepare('SELECT * FROM providers').all()) {
      try {
        this.register(row);
      } catch (err) {
        skipped.push(`${row.name}: ${err.message}`);
      }
    }
    return skipped;
  }

  register(row) {
    let apiKey = null;
    if (row.key_enc) {
      if (!this.cipher) {
        throw new Error('its key is encrypted; set NOVA_ENCRYPTION_KEY to use it.');
      }
      apiKey = this.decryptKey(row.key_enc);
    }
    const adapter = {
      ...createOpenAIAdapter({
        id: this.adapterId(row.id),
        baseUrl: row.base_url,
        apiKey,
        models: JSON.parse(row.models_json),
      }),
      kind: isLocalUrl(row.base_url) ? 'local' : 'cloud',
      label: row.name,
    };
    this.gateway.unregister(adapter.id);
    this.gateway.register(adapter);
  }

  /** Model ids already served by other providers, which would make routing ambiguous. */
  assertUniqueModels(models, ownAdapterId) {
    const taken = new Map();
    for (const m of this.gateway.listModels()) {
      if (m.provider !== ownAdapterId) taken.set(m.id, m.providerLabel);
    }
    for (const id of models) {
      if (taken.has(id)) throw bad(`"${id}" is already offered by ${taken.get(id)}. Model names must be unique.`, 409);
    }
  }

  /** Models offered by an address, with the key given just for this request (it is not stored). */
  async discover({ baseUrl, apiKey }) {
    return fetchModelList(normalizeBaseUrl(baseUrl), cleanKey(apiKey));
  }

  /** Models offered by a stored provider, marked with which are already added. */
  async discoverStored(id) {
    const row = this.row(id);
    if (!row) return null;
    const apiKey = row.key_enc ? this.decryptKey(row.key_enc) : null;
    const chosen = new Set(JSON.parse(row.models_json));
    const models = await fetchModelList(row.base_url, apiKey);
    return models.map((m) => ({ ...m, added: chosen.has(m.id) }));
  }

  decryptKey(keyEnc) {
    if (!this.cipher) throw bad('Set NOVA_ENCRYPTION_KEY to use this provider.', 409);
    // SQLite returns BLOB columns as Uint8Array; the cipher needs a Buffer.
    return this.cipher.decrypt(Buffer.from(keyEnc)).toString('utf8');
  }

  add({ name, baseUrl, apiKey, models }) {
    const cleanN = cleanName(name);
    const url = normalizeBaseUrl(baseUrl);
    const key = cleanKey(apiKey);
    const chosen = cleanModels(models);
    if (key && !this.cipher) {
      throw bad('Set NOVA_ENCRYPTION_KEY first (npm run db-key). Nova stores API keys encrypted only.', 409);
    }
    const id = randomUUID();
    this.assertUniqueModels(chosen, this.adapterId(id));
    const t = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO providers (id, name, base_url, key_hint, key_enc, models_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        cleanN,
        url,
        key ? `••••${key.slice(-4)}` : null,
        key ? this.cipher.encrypt(Buffer.from(key, 'utf8')) : null,
        JSON.stringify(chosen),
        t,
        t,
      );
    this.register(this.row(id));
    return this.get(id);
  }

  /** Rename, or change the chosen models. */
  update(id, patch) {
    const row = this.row(id);
    if (!row) return null;
    const name = patch.name !== undefined ? cleanName(patch.name) : row.name;
    const models = patch.models !== undefined ? cleanModels(patch.models) : JSON.parse(row.models_json);
    this.assertUniqueModels(models, this.adapterId(id));
    this.db
      .prepare('UPDATE providers SET name = ?, models_json = ?, updated_at = ? WHERE id = ?')
      .run(name, JSON.stringify(models), new Date().toISOString(), id);
    this.register(this.row(id));
    return this.get(id);
  }

  remove(id) {
    const changed = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id).changes > 0;
    if (changed) this.gateway.unregister(this.adapterId(id));
    return changed;
  }

  /** A one-word round trip to one model, so the administrator sees whether it answers. */
  async testModel(model) {
    const started = Date.now();
    let reply = '';
    try {
      const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
      for await (const ev of this.gateway.stream({
        model,
        mode: 'auto',
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
      }, signal)) {
        if (ev.type === 'delta') reply += ev.text;
      }
      return { ok: true, model, latencyMs: Date.now() - started, reply: reply.trim().slice(0, 120) };
    } catch (err) {
      return { ok: false, model, latencyMs: Date.now() - started, error: err.message };
    }
  }
}

/** Fetch GET {base}/models. Errors never include the key. */
async function fetchModelList(baseUrl, apiKey) {
  const headers = apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  let res;
  try {
    res = await fetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS) });
  } catch {
    throw bad('Could not reach that address. Check the address and that the server is running.', 502);
  }
  if (res.status === 401 || res.status === 403) throw bad('The provider rejected this key.', 401);
  if (!res.ok) throw bad(`The provider answered with HTTP ${res.status}.`, 502);
  const data = await res.json().catch(() => null);
  if (!data || !Array.isArray(data.data)) {
    throw bad('That address did not return a model list. Check that it is an OpenAI-compatible address ending in /v1.', 502);
  }
  return data.data
    .map((m) => m?.id)
    .filter((id) => typeof id === 'string' && id.length > 0)
    .sort()
    .map((id) => ({ id, likelyChat: !NON_CHAT.test(id) }));
}
