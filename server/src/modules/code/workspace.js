/**
 * Code workspace: index a local repository so its files can be searched and cited.
 *
 * Safety:
 *  - Repositories must live inside NOVA_WORKSPACE_ROOT (checked on the resolved real path,
 *    so symlinks cannot escape it). Without a root, the feature is disabled.
 *  - Symlinks, dependency and build folders, and large or binary files are skipped.
 *  - Git is used read-only: status and diff only. Nova never commits, checks out, or pushes.
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { adapterFor } from '../files/extract.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', 'coverage']);
const MAX_FILES = 500;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIFF_CHARS = 200 * 1024;

export class WorkspaceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'WorkspaceError';
    this.status = status;
  }
}

export class CodeWorkspace {
  /**
   * @param {{ db: import('node:sqlite').DatabaseSync, files: any, root: string|null }} deps
   */
  constructor({ db, files, root }) {
    this.db = db;
    this.files = files;
    this.root = root ? fs.realpathSync(root) : null;
  }

  get enabled() {
    return this.root !== null;
  }

  /** Resolve a user-supplied path and require it to be a directory inside the root. */
  resolveRepoPath(input) {
    if (!this.root) throw new WorkspaceError('The code workspace is disabled. Set NOVA_WORKSPACE_ROOT to a folder to enable it.', 403);
    const inside = (p) => p === this.root || p.startsWith(this.root + path.sep);
    // Check the lexical path first, so the response does not reveal what exists outside the root.
    const lexical = path.resolve(this.root, String(input ?? ''));
    if (!inside(lexical)) throw new WorkspaceError('Repositories must be inside the workspace root.', 403);
    let real;
    try {
      real = fs.realpathSync(lexical);
    } catch {
      throw new WorkspaceError('That folder does not exist.', 404);
    }
    // Then check the real path, so a symlink inside the root cannot point outside it.
    if (!inside(real)) throw new WorkspaceError('Repositories must be inside the workspace root.', 403);
    if (!fs.statSync(real).isDirectory()) throw new WorkspaceError('That path is not a folder.');
    return real;
  }

  /** Register a repository for this user and index its files. */
  async register(input, userId) {
    const real = this.resolveRepoPath(input);
    const existing = this.db.prepare('SELECT * FROM code_repos WHERE path = ? AND user_id = ?').get(real, userId);
    const repo = existing ?? this.insertRepo(real, userId);
    const indexed = await this.index(repo);
    return { ...repo, indexed, relativePath: path.relative(this.root, real) || '.' };
  }

  insertRepo(real, userId) {
    const id = randomUUID();
    const t = new Date().toISOString();
    this.db.prepare('INSERT INTO code_repos (id, user_id, path, created_at) VALUES (?, ?, ?, ?)').run(id, userId, real, t);
    return { id, user_id: userId, path: real, created_at: t };
  }

  list(userId) {
    return this.db.prepare('SELECT * FROM code_repos WHERE user_id = ? ORDER BY created_at').all(userId)
      .map((r) => ({ ...r, relativePath: path.relative(this.root ?? '', r.path) || '.' }));
  }

  getRepo(id, userId) {
    const r = this.db.prepare('SELECT * FROM code_repos WHERE id = ? AND user_id = ?').get(id, userId);
    if (!r) throw new WorkspaceError('Repository not found.', 404);
    return r;
  }

  /**
   * Walk the repository and add supported text files to the library.
   * Files are deduplicated by content hash, so re-indexing is cheap.
   * @returns {Promise<{ added: number, skipped: number, truncated: boolean }>}
   */
  async index(repo) {
    let added = 0;
    let skipped = 0;
    let truncated = false;
    const stack = [repo.path];
    while (stack.length) {
      const dir = stack.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) { skipped++; continue; }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).slice(1).toLowerCase() || (entry.name.toLowerCase() === 'dockerfile' ? 'dockerfile' : '');
        if (!adapterFor(ext) || adapterFor(ext).name !== 'text') { skipped++; continue; }
        const st = fs.statSync(full);
        if (st.size === 0 || st.size > MAX_FILE_BYTES) { skipped++; continue; }
        if (added >= MAX_FILES) { truncated = true; break; }
        // Source is the path relative to the workspace root, so citations show where a file lives.
        const sourcePath = path.relative(this.root, full).split(path.sep).join('/');
        const { created } = this.files.upload({
          name: entry.name,
          buffer: fs.readFileSync(full),
          sourceUrl: `workspace:${sourcePath}`,
          userId: repo.user_id,
        });
        if (created) added++;
      }
      if (truncated) break;
    }
    return { added, skipped, truncated };
  }

  /** Read-only git status for a registered repository. */
  async status(id, userId) {
    const repo = this.getRepo(id, userId);
    return this.git(repo.path, ['status', '--short', '--branch']);
  }

  /** Read-only git diff (working tree vs. index), size-capped. */
  async diff(id, userId) {
    const repo = this.getRepo(id, userId);
    const out = await this.git(repo.path, ['diff', '--no-color', '--stat', '-p']);
    return out.length > MAX_DIFF_CHARS ? `${out.slice(0, MAX_DIFF_CHARS)}\n… diff truncated` : out;
  }

  git(cwd, args) {
    return new Promise((resolve, reject) => {
      execFile('git', ['-C', cwd, ...args], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message).split('\n')[0];
          reject(new WorkspaceError(/not a git repository/i.test(msg) ? 'This folder is not a git repository.' : `git failed: ${msg.slice(0, 200)}`));
        } else {
          resolve(stdout);
        }
      });
    });
  }
}
