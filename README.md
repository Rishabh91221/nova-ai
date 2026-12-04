# Nova AI

A private, local-first, provider-independent AI workspace. This repository implements the
*Nova AI Complete System Architecture (v1.0, December 2026)* as a modular monolith.

## Quick start

Requires Node.js 22.13+ (built-in `node:sqlite`, `fetch`, and `node:test`). The default setup needs no dependencies. The encrypted-database driver is optional and installed by `npm install`.

```bash
npm start                  # http://127.0.0.1:3000
npm test                   # 109 tests
npm run user -- create <name> --admin   # create an account (password via NOVA_PASSWORD or stdin)
npm run restore -- <backup-file>   # restore a backup from the terminal (stop the server first)
npm run db-key                      # print a new 64-hex key for NOVA_DB_KEY or NOVA_ENCRYPTION_KEY
npm run encrypt-db                  # encrypt an existing plaintext database in place (stop the server first)
```

Works out of the box with the built-in offline `echo-1` model. Add real capability with environment variables:

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `NOVA_OPENAI_MODELS` | OpenAI or any OpenAI-compatible cloud endpoint. The key stays server-side. |
| `OLLAMA_BASE_URL`, `NOVA_OLLAMA_MODELS` | Local open-weight models through Ollama. |
| `NOVA_EMBED_MODEL` | Ollama embedding model for semantic search (e.g. `nomic-embed-text`). Without it, a built-in lexical embedder is used. |
| `NOVA_TRANSCRIBE_CMD` | Command that prints a transcript for a WAV path (its last argument), e.g. a whisper.cpp wrapper. Enables audio and video transcription. |
| `NOVA_OCR_LANG` | Tesseract language, default `eng`. |
| `NOVA_SEARCH_URL` | SearXNG-compatible JSON search endpoint for web research. |
| `NOVA_ALLOW_PRIVATE_URLS=1` | Let research fetch private and loopback addresses. Off by default. |
| `NOVA_WORKSPACE_ROOT` | Folder that code repositories may be indexed from. Unset disables the code workspace. |
| `NOVA_IDLE_LOCK_MINUTES` | Ask for the password again after this many idle minutes (default 15, 0 disables). |
| `NOVA_ENCRYPTION_KEY` | 64 hex characters. Encrypts stored originals and backups (AES-256-GCM). |
| `NOVA_DB_KEY` | 64 hex characters. Encrypts the database file itself (SQLCipher). Needs `npm install`. Losing this key loses the data. |
| `NOVA_PRICING` | JSON of prices per million tokens, e.g. `{"gpt-4o-mini":{"input":0.15,"output":0.6}}`. Unpriced models show no cost. |
| `NOVA_PRICING_CURRENCY` | Three-letter currency for the prices, default `USD`. |
| `NOVA_EMBED_BACKEND` | `ollama` (default) or `openai-compatible`, for `NOVA_EMBED_MODEL`. |
| `NOVA_EMBED_URL`, `NOVA_EMBED_API_KEY` | Base URL (ending in `/v1`) and optional key of an OpenAI-compatible embeddings server (llama.cpp, LM Studio, vLLM). Used with `NOVA_EMBED_BACKEND=openai-compatible`. |
| `NOVA_AGENT_MAX_STEPS` | Step limit per agent run (default 6). |
| `NOVA_HOST`, `NOVA_PORT`, `NOVA_DATA_DIR`, `NOVA_DB_FILE` | Network and storage locations. |

Generate keys with `npm run db-key`.

**Encrypting the database.** Set `NOVA_DB_KEY` and a new install starts with an encrypted database file (SQLCipher). An existing plaintext database is converted with `npm run encrypt-db` while the server is stopped. The schema and data are kept, the result is verified, and the plaintext original is copied to `<name>.plaintext-<time>`. Delete that copy once you have checked the result. Without a key the database stays plaintext, and the security status says so. A lost key means the data cannot be read.

**Semantic search.** By default Nova uses a built-in lexical embedder, which matches shared words but not meaning. For meaning-based search, run an embedding model locally. With Ollama, set `NOVA_EMBED_MODEL` (for example `nomic-embed-text`). With any OpenAI-compatible local server (llama.cpp, LM Studio, vLLM), set `NOVA_EMBED_BACKEND=openai-compatible`, `NOVA_EMBED_URL` and `NOVA_EMBED_MODEL`. Nova does not download models, so install the model on your machine first.

Document, OCR and media reading uses tools installed on the machine. Nova detects them at runtime and reports any that are missing:

| Reads | Needs |
|---|---|
| .txt .md .csv .json .yaml .html and source code | nothing |
| .pdf | `pdftotext` (poppler-utils) |
| .docx .odt .epub .rtf | `pandoc` |
| .png .jpg .tif .bmp (OCR) | `tesseract` |
| .xlsx .pptx .zip .tar | `unzip`, `tar` |
| .mp3 .wav .m4a .mp4 .mov … | `ffmpeg` and `NOVA_TRANSCRIBE_CMD` |

`GET /api/v1/files/support` reports which of these are available on this machine.

## What it does

- **Chat:** streaming replies, stop, search across conversations, pin and archive. Replies are persisted as they arrive; a stopped reply keeps its partial text.
- **Model providers:** administrators open **Admin → Model providers**, paste an OpenAI-compatible address and its API key, press **List models**, tick the models to offer, and add. Each provider's models can be tested with one word, and models can be added or removed later. A key is stored encrypted (it needs `NOVA_ENCRYPTION_KEY`) and is never shown again; the page shows its last four characters. A server on your own network needs no key and is marked on-device. Model names must be unique across providers, because routing is by name. The equivalent API is under `/api/v1/admin/providers`.
- **Compare models:** send one prompt to two or three models at once and see each reply, its latency, tokens and estimated cost. Comparisons are not saved to a conversation. A model that fails shows its own error.
- **Cost estimates:** with `NOVA_PRICING` set, the usage report shows an estimated cost per model in your currency. Nova never fetches prices, so keep them current yourself.
- **Editing and regenerating:** edit a message you sent, or regenerate a reply. Both remove the replies that follow the change, then answer again. Search and the conversation title follow the new text. Only one reply can be written in a conversation at a time.
- **Branching:** copy a conversation up to any message into a new conversation. The original is untouched, so use Branch when you want to keep the later replies.
- **Model gateway:** one interface for cloud, local and offline models. Routing checks capabilities and the `auto`/`local`/`cloud` mode before any call. Each reply records whether it was processed on the device or sent to a cloud provider.
- **Knowledge:** upload files; they are read, chunked, and indexed by keyword (FTS5, BM25) and by meaning (embeddings). Keyword and semantic results are merged with reciprocal rank fusion. Replies cite the excerpts they used.
- **Memory:** facts you ask Nova to remember. You can view, add and delete them. Nothing is stored unless you do.
- **Research:** add public web pages by URL; search the web through a configured provider. Private addresses are refused by default, and each redirect is checked.
- **Agents:** a bounded plan-act loop over five tools: search files, search conversations, list memories, add memory, add web page. Actions that change state or reach the network wait for your approval. Every step is recorded.
- **Code workspace:** index a repository inside `NOVA_WORKSPACE_ROOT` (symlinks, `node_modules`, build folders and binaries are skipped). Git status and diff are shown read-only. Nova never commits, checks out or pushes.
- **Accounts:** each user has private conversations, files, memories, agent runs, code repositories and research. Passwords are scrypt-hashed, sessions expire after 7 days and are stored as digests, and failed sign-ins are rate limited. Administrators manage accounts, backups and restores.
- **Security:** idle lock, encrypted originals and backups, and a `/api/v1/security` status endpoint that states exactly what is and is not encrypted.
- **Usage:** administrators see per-model call counts, failures, token totals, average latency and estimated cost at `GET /api/v1/admin/usage` and in the Admin panel. Usage is not tied to accounts, so it is admin-only.
- **Backups:** `POST /api/v1/admin/backup` writes an online snapshot (encrypted when a key is set). Administrators can restore from the Admin panel: the backup is verified with SQLite's integrity check and staged, then applied at the next restart. The previous database is kept. `npm run restore` does the same from the terminal.
- **Installable web app:** a web app manifest and a service worker cache the app shell. API responses are never cached.
- **Container:** a `Dockerfile` that installs the optional tools.

## Architecture

```
web/                    Browser workspace (plain ES modules, no build step) + PWA files
server/src/
  index.js              Composition root: the only place that wires concrete implementations
  restore.js            Backup restore (CLI and function)
  config.js             Environment configuration; secrets are read here only
  db.js                 SQLite (node:sqlite), versioned migrations, crash recovery
  api/app.js            /api/v1 routes, SSE chat streaming, token auth, static files
  security/cipher.js    AES-256-GCM for stored originals and backups
  gateway/              Model gateway and adapters (echo, OpenAI-compatible, Ollama)
  modules/
    conversations/      Chats and messages (repository)
    chat/               Chat turn: persist, ground with context, stream, stop
    knowledge/          Full-text queries, embeddings, grounding context
    files/              Ingestion: format adapters, chunking, indexing, status
    memory/             User-controlled memories
    research/           URL fetching with SSRF guards, web search
    agents/             Agent runs: tools, approvals, step log
    code/               Code workspace: safe indexing, read-only git
tests/                  node:test suites (109 tests) + Playwright UI scripts
docs/                   Screenshots of the running workspace
```

Design decisions:

- **One model gateway.** The UI and services never call a provider directly.
- **Honest locality.** Each reply says where it was processed.
- **Secrets stay server-side.** Keys are never returned, and provider errors are scrubbed of credentials.
- **Untrusted content stays data.** Document text, web pages and tool output are fenced and labelled, and the UI renders them as text only. Agent tool output never triggers an action on its own.
- **Consequential actions need approval.** Writing memory and fetching pages wait for the user.
- **Missing tools are reported, not hidden.** Each capability states what it needs.

## Status

| Area | Status |
|---|---|
| Chat, streaming, stop, search, history | Done |
| Edit, regenerate, branch | Done. Edit and regenerate remove the later replies, so use Branch to keep them. |
| Model gateway (cloud, local, offline) | Done. Side-by-side comparison of two or three models, and per-model usage with estimated cost. |
| File ingestion: text, code, PDF, Word, OCR, Office, archives | Done, using installed tools |
| Audio and video transcription | Done when `NOVA_TRANSCRIBE_CMD` is set. No speech engine is bundled. |
| Full-text search | Done (FTS5) |
| Semantic search | Done. Ollama and OpenAI-compatible local embedding servers are supported. The default embedder is lexical, not semantic. |
| Memory | Done |
| Research (URLs and web search) | Done. Web search needs a SearXNG-compatible endpoint. |
| Agents | Done. Five tools, approval for consequential actions. |
| Coding workspace | Done: indexing, read-only git status and diff. No commits, edits or command execution. |
| Usage reporting | Done for administrators: per-model calls, failures, tokens, latency. |
| Authentication | Done: user accounts, scrypt passwords, sessions, admin role, per-user data isolation. |
| Encryption at rest | Done. Originals and backups are encrypted with `NOVA_ENCRYPTION_KEY`. The database file is encrypted with SQLCipher when `NOVA_DB_KEY` is set. |
| Application lock | Done in the browser (idle lock). |
| Backups and restore | Done: snapshot, verified restore from the UI (applied at restart) and the CLI. |
| Container image | Dockerfile and `docker-compose.yml` written, with a health check and a non-root user. **Not built or run in this environment**, because no Docker daemon was reachable. |
| Desktop app (Tauri 2) | Source written in `desktop/`. The shell starts the Node server on a free loopback port and shows the workspace. **Not compiled here**, because no Rust toolchain was available. |
| Mobile apps (Capacitor) | Source written in `mobile/`. The Android and iOS projects were generated and synced. **Not built into an app here**, because the Android SDK and Xcode are not available. The app opens the workspace from your own Nova server. |

## Desktop, mobile and container builds

**Desktop (Tauri 2).** Install Rust (1.77.2 or newer), the Tauri CLI (`cargo install tauri-cli --version "^2"`) and the platform's WebView dependencies (see the Tauri prerequisites). Then, from `desktop/src-tauri`:

```bash
cargo tauri icon icons/icon.png     # generate the platform icon sizes once
cargo tauri dev                     # run against this repository
cargo tauri build                   # build an installer
```

The installed app needs Node.js 22.13 or newer on the machine, or a path set in `NOVA_NODE`. Each user's data lives in the app's data folder. The bundle does not include the optional encrypted-database driver. To use `NOVA_DB_KEY` in the desktop app, add `node_modules` to `bundle.resources` in `tauri.conf.json`.

**Mobile (Capacitor).** The phone opens the workspace from your Nova server, so the server must be reachable from it. Use `https`, for example through Tailscale Serve or a reverse proxy. Plain `http` works only for private network addresses.

```bash
cd mobile
npm install
NOVA_SERVER_URL=https://nova.example.ts.net npm run android   # or: npm run ios
```

Building needs Android Studio (Android) or Xcode on a Mac (iOS). The generated projects are in `mobile/android` and `mobile/ios`.

**Container.** `docker compose up -d --build` builds the image and serves Nova on `127.0.0.1:3000`. Put `NOVA_DB_KEY` and `NOVA_ENCRYPTION_KEY` in a `.env` file beside `docker-compose.yml`.

## Limits to know about

- **Keyword retrieval** matches words. Camel-case and underscore identifiers are split for code search.
- **The lexical embedder** matches shared words and spelling pieces, not meaning. Use `NOVA_EMBED_MODEL` for meaning (see above).
- **Chunks** are up to 1,000 characters, and each repeats the last ~150 characters of the one before it on the same page. Files indexed before this change are re-read automatically at startup. Administrators can also run `POST /api/v1/admin/reindex`. Overlap does not cross page boundaries.
- **Agents** rely on the model producing JSON actions. A model that does not follow the format gets its reply treated as the final answer.
- **Research** fetches one page at a time. It does not crawl, and it does not check claims against sources.
- **The code workspace** indexes at most 500 files per repository, each up to 1 MB. Identical files share one record, so the citation shows only the first path it was seen at.
- **Media transcription** depends on the command you provide. Timestamps are not produced unless that command provides them.
- **Restore needs a restart.** The live database cannot be swapped under running services, so a restore takes effect at the next start.
- **Edit and regenerate are destructive.** They remove the later replies. Branch keeps them.
- **Cost figures are estimates.** They use the prices you enter in `NOVA_PRICING`, and the token counts providers report.
- **Account limits.** No email or password reset: an administrator resets a password by creating a new account. No two-factor sign-in.
