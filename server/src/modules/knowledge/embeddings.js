/**
 * Embedding providers for semantic retrieval.
 *
 * Two backends behind one interface:
 *  - HashNgramEmbedder: always available, no model or network. Feature hashing over
 *    words and character trigrams. It captures shared word pieces and spelling
 *    variants, not meaning, so it is a dependable baseline rather than true semantics.
 *  - OllamaEmbedder: a real embedding model served locally by Ollama
 *    (set NOVA_EMBED_MODEL, e.g. nomic-embed-text). Captures meaning.
 *
 * Vectors are L2-normalized, so cosine similarity is a dot product.
 */

import { STOPWORDS } from './fts.js';

export const HASH_DIM = 512;

/** FNV-1a 32-bit hash. */
function fnv1a(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function normalize(vec) {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const n = Math.sqrt(sum) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= n;
  return vec;
}

export class HashNgramEmbedder {
  constructor() {
    this.id = `hash-ngram-${HASH_DIM}`;
    this.dim = HASH_DIM;
    // Similarity below this is treated as unrelated, so unrelated chunks are not cited.
    this.minScore = 0.2;
  }

  async embed(texts) {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text) {
    const vec = new Float32Array(this.dim);
    const words = text.normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 && !STOPWORDS.has(w));
    const add = (feature, weight) => {
      const bucket = fnv1a(feature) % this.dim;
      const sign = fnv1a(feature, 0x9e3779b9) & 1 ? 1 : -1;
      vec[bucket] += sign * weight;
    };
    for (const w of words) {
      add(`w:${w}`, 1);
      const padded = `#${w}#`;
      for (let i = 0; i + 3 <= padded.length; i++) add(`g:${padded.slice(i, i + 3)}`, 0.5);
    }
    return normalize(vec);
  }
}

export class OllamaEmbedder {
  /** @param {{ baseUrl: string, model: string, minScore?: number }} cfg */
  constructor(cfg) {
    this.baseUrl = cfg.baseUrl.replace(/\/$/, '');
    this.model = cfg.model;
    this.id = `ollama:${cfg.model}`;
    this.dim = null; // learned from the first response
    this.minScore = cfg.minScore ?? 0.45;
  }

  async embed(texts) {
    const res = await fetch(`${this.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) throw new Error(`Ollama embeddings returned HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      throw new Error('Ollama returned an unexpected embedding response');
    }
    this.dim = data.embeddings[0].length;
    return data.embeddings.map((e) => normalize(Float32Array.from(e)));
  }
}

/**
 * Any server that speaks the OpenAI embeddings API on the local machine: llama.cpp's server,
 * LM Studio, vLLM and similar. POST {base}/embeddings with { model, input }.
 */
export class OpenAICompatEmbedder {
  /** @param {{ baseUrl: string, model: string, apiKey?: string|null, minScore?: number }} cfg */
  constructor(cfg) {
    this.baseUrl = cfg.baseUrl.replace(/\/$/, '');
    this.model = cfg.model;
    this.apiKey = cfg.apiKey ?? null;
    this.id = `openai-compatible:${cfg.model}`;
    this.dim = null;
    this.minScore = cfg.minScore ?? 0.45;
  }

  async embed(texts) {
    const headers = { 'content-type': 'application/json' };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!res.ok) throw new Error(`Embeddings server returned HTTP ${res.status}`);
    const data = await res.json();
    const rows = Array.isArray(data.data) ? [...data.data].sort((a, b) => a.index - b.index) : [];
    if (rows.length !== texts.length || !Array.isArray(rows[0]?.embedding)) {
      throw new Error('The embeddings server returned an unexpected response.');
    }
    this.dim = rows[0].embedding.length;
    return rows.map((r) => normalize(Float32Array.from(r.embedding)));
  }
}

/** @returns {HashNgramEmbedder|OllamaEmbedder|OpenAICompatEmbedder} */
export function createEmbedder(env = process.env) {
  if (env.NOVA_EMBED_MODEL) {
    const backend = env.NOVA_EMBED_BACKEND ?? 'ollama';
    if (backend === 'openai-compatible') {
      if (!env.NOVA_EMBED_URL) throw new Error('NOVA_EMBED_URL is required when NOVA_EMBED_BACKEND=openai-compatible.');
      return new OpenAICompatEmbedder({
        baseUrl: env.NOVA_EMBED_URL,
        model: env.NOVA_EMBED_MODEL,
        apiKey: env.NOVA_EMBED_API_KEY || null,
      });
    }
    if (backend !== 'ollama') throw new Error(`Unknown NOVA_EMBED_BACKEND "${backend}". Use ollama or openai-compatible.`);
    return new OllamaEmbedder({
      baseUrl: env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
      model: env.NOVA_EMBED_MODEL,
    });
  }
  return new HashNgramEmbedder();
}

/** Float32Array <-> Buffer for SQLite BLOB storage. */
export function toBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}
export function fromBlob(buf) {
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}
