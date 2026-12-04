/**
 * Composition root: the only place that knows about concrete providers and
 * infrastructure. Everything else depends on interfaces.
 */
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { ModelGateway } from './gateway/gateway.js';
import { createEchoAdapter } from './gateway/adapters/echo.js';
import { createOllamaAdapter } from './gateway/adapters/ollama.js';
import { createOpenAIAdapter } from './gateway/adapters/openai.js';
import { createApp } from './api/app.js';
import { FilesService } from './modules/files/files-service.js';
import { MemoryRepository } from './modules/memory/repository.js';
import { createContextBuilder } from './modules/knowledge/context.js';
import { createEmbedder } from './modules/knowledge/embeddings.js';
import { ConversationRepository } from './modules/conversations/repository.js';
import { ResearchService } from './modules/research/research.js';
import { AgentService, createToolRegistry } from './modules/agents/agent.js';
import { CodeWorkspace } from './modules/code/workspace.js';
import { createCipher } from './security/cipher.js';
import { AccountService } from './modules/auth/accounts.js';
import { applyStagedRestore } from './restore.js';
import { ProviderService } from './modules/providers/providers.js';

export function buildServer(config = loadConfig(), { dbFile, storageDir } = {}) {
  const dbPath = dbFile ?? config.dbFile;
  // A restore staged while the server ran is applied now, before anything holds the database open.
  if (dbPath !== ':memory:') applyStagedRestore(dbPath);
  const db = openDatabase(dbPath, { key: config.dbKey });
  const cipher = createCipher(config.encryptionKey);
  const accounts = new AccountService(db);
  accounts.purgeExpired();

  const adapters = [createEchoAdapter()];
  if (config.providers.ollama) adapters.push(createOllamaAdapter(config.providers.ollama));
  if (config.providers.openai) adapters.push(createOpenAIAdapter(config.providers.openai));
  const gateway = new ModelGateway(adapters);
  const providerService = new ProviderService({ db, cipher, gateway });
  for (const problem of providerService.loadAll()) console.warn(`Provider not loaded: ${problem}`);

  const files = new FilesService({ db, storageDir: storageDir ?? config.storageDir, cipher, embedder: createEmbedder() });
  // Files indexed by an older chunker are re-read in the background, so retrieval improves on upgrade.
  files.reindexStale();
  const memories = new MemoryRepository(db);
  const context = createContextBuilder({ files, memories });
  const research = new ResearchService({ files, searchUrl: config.searchUrl, allowPrivate: config.allowPrivateUrls });
  const agents = new AgentService({
    db,
    gateway,
    tools: createToolRegistry({ files, repo: new ConversationRepository(db), memories, research }),
    maxSteps: config.agentMaxSteps,
  });
  const workspace = new CodeWorkspace({ db, files, root: config.workspaceRoot });

  const app = createApp({
    db,
    gateway,
    files,
    memories,
    context,
    research,
    agents,
    workspace,
    accounts,
    cipher,
    webDir: config.webDir,
    backupDir: config.backupDir,
    dbFile: dbPath,
    idleLockMinutes: config.idleLockMinutes,
    dbKey: config.dbKey,
    pricing: config.pricing,
    currency: config.currency,
    providerService,
  });
  return { ...app, db, gateway, providerService, files, memories, research, agents, workspace, accounts, cipher, config };
}

// Run only when executed directly, not when imported by tests.
if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  const { server, db, files, agents } = buildServer(config);
  server.listen(config.port, config.host, () => {
    console.log(`Nova AI listening on http://${config.host}:${config.port}`);
  });
  const shutdown = async () => {
    server.close();
    await agents.whenIdle();
    await files.whenIdle();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
