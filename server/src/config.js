/**
 * Runtime configuration, read once from environment variables.
 * Secrets (API keys) are read here only and never returned by any API.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePricing, parseCurrency } from './modules/usage/pricing.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

export function loadConfig(env = process.env) {
  const dataDir = env.NOVA_DATA_DIR ?? path.join(root, 'data');
  return {
    port: Number(env.NOVA_PORT ?? 3000),
    host: env.NOVA_HOST ?? '127.0.0.1',
    dataDir,
    webDir: path.join(root, 'web'),
    storageDir: path.join(dataDir, 'files'),
    backupDir: path.join(dataDir, 'backups'),
    // Use ':memory:' in tests; a file path for real use.
    dbFile: env.NOVA_DB_FILE ?? path.join(dataDir, 'nova.db'),
    // 64 hex characters. When set, stored originals and backups are encrypted (AES-256-GCM).
    encryptionKey: env.NOVA_ENCRYPTION_KEY || null,
    // 64 hex characters. When set, the database file itself is encrypted (SQLCipher).
    dbKey: env.NOVA_DB_KEY || null,
    // Prices per million tokens, e.g. {"gpt-4o-mini":{"input":0.15,"output":0.60}}. Unpriced models show no cost.
    pricing: parsePricing(env.NOVA_PRICING),
    currency: parseCurrency(env.NOVA_PRICING_CURRENCY),
    // SearXNG-compatible JSON search endpoint for web research.
    searchUrl: env.NOVA_SEARCH_URL || null,
    // Off by default: research refuses to fetch private, loopback and link-local addresses.
    allowPrivateUrls: env.NOVA_ALLOW_PRIVATE_URLS === '1',
    // Repositories can only be indexed from inside this folder. Unset disables the code workspace.
    workspaceRoot: env.NOVA_WORKSPACE_ROOT || null,
    agentMaxSteps: Number(env.NOVA_AGENT_MAX_STEPS ?? 6),
    // Lock the workspace after this many idle minutes. 0 disables the lock.
    idleLockMinutes: Number(env.NOVA_IDLE_LOCK_MINUTES ?? 15),
    providers: {
      openai: env.OPENAI_API_KEY
        ? {
            id: 'openai',
            kind: 'openai-compatible',
            baseUrl: env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
            apiKey: env.OPENAI_API_KEY, // server-side only
            models: (env.NOVA_OPENAI_MODELS ?? 'gpt-4o-mini').split(',').map((s) => s.trim()),
          }
        : null,
      ollama: {
        id: 'ollama',
        kind: 'ollama',
        baseUrl: env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434',
        models: (env.NOVA_OLLAMA_MODELS ?? 'llama3.2').split(',').map((s) => s.trim()),
      },
    },
  };
}
