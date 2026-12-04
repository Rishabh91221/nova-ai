/**
 * User accounts and sessions.
 *
 *  - Passwords are hashed with scrypt (random salt, memory-hard). Plain text is never stored.
 *  - A login returns an opaque random token. Only its SHA-256 digest is stored, so a copy of
 *    the database cannot be replayed as a session.
 *  - Sessions expire after SESSION_DAYS and can be revoked by logout.
 *  - Failed logins are rate limited per username, to slow password guessing.
 *  - Roles: `admin` manages users, backups and restores; `user` works in their own data only.
 */
import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);
const SCRYPT = { N: 16384, r: 8, p: 1, keyLen: 64 };
export const SESSION_DAYS = 7;
export const MIN_PASSWORD_CHARS = 10;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

const now = () => new Date().toISOString();
const digest = (token) => createHash('sha256').update(token).digest('hex');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keyLen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: 64 * 1024 * 1024 });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored ?? '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: 64 * 1024 * 1024,
  });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export class AccountService {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db, { clock = Date.now } = {}) {
    this.db = db;
    this.clock = clock;
    /** @type {Map<string, number[]>} failed login timestamps by username */
    this.failures = new Map();
  }

  hasUsers() {
    return this.db.prepare('SELECT 1 FROM users LIMIT 1').get() !== undefined;
  }

  publicUser(row) {
    return row ? { id: row.id, username: row.username, role: row.role, createdAt: row.created_at } : null;
  }

  listUsers() {
    return this.db.prepare('SELECT * FROM users ORDER BY created_at').all().map((r) => this.publicUser(r));
  }

  /**
   * Create an account. The first account becomes an admin and claims any data that was
   * stored before accounts existed (legacy single-user installs).
   */
  async createUser({ username, password, role = 'user' }) {
    const name = String(username ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,31}$/.test(name)) {
      throw new AuthError('Usernames are 2 to 32 characters: letters, digits, dots, dashes or underscores.');
    }
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_CHARS) {
      throw new AuthError(`Passwords must be at least ${MIN_PASSWORD_CHARS} characters.`);
    }
    if (password.length > 200) throw new AuthError('Passwords are limited to 200 characters.');
    if (this.db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      throw new AuthError('That username is taken.', 409);
    }
    const first = !this.hasUsers();
    const effectiveRole = first ? 'admin' : role === 'admin' ? 'admin' : 'user';
    const id = randomUUID();
    const hash = await hashPassword(password);
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, name, hash, effectiveRole, now());
      if (first) {
        for (const table of ['conversations', 'memories', 'files', 'agent_runs', 'code_repos']) {
          this.db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`).run(id);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.publicUser(this.db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  }

  /** Returns a session token for valid credentials, or throws the same error for any mismatch. */
  async login(username, password) {
    const name = String(username ?? '').trim().toLowerCase();
    const recent = (this.failures.get(name) ?? []).filter((t) => this.clock() - t < FAILURE_WINDOW_MS);
    if (recent.length >= MAX_FAILURES) {
      throw new AuthError('Too many failed sign-ins. Wait 15 minutes and try again.', 429);
    }
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(name);
    // Verify even for unknown users, so response time does not reveal which names exist.
    const ok = await verifyPassword(String(password ?? ''), row ? row.password_hash : DUMMY_HASH);
    if (!row || !ok) {
      this.failures.set(name, [...recent, this.clock()]);
      throw new AuthError('Wrong username or password.', 401);
    }
    this.failures.delete(name);
    const token = randomBytes(32).toString('base64url');
    const created = new Date(this.clock());
    const expires = new Date(this.clock() + SESSION_DAYS * 24 * 3600 * 1000);
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(digest(token), row.id, created.toISOString(), expires.toISOString());
    return { token, user: this.publicUser(row) };
  }

  /** The user behind a session token, or null when the token is unknown or expired. */
  userForToken(token) {
    if (!token) return null;
    const row = this.db
      .prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.expires_at > ?`)
      .get(digest(token), now());
    return row ? this.publicUser(row) : null;
  }

  revoke(token) {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(digest(token));
  }

  purgeExpired() {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
  }
}

// A valid scrypt hash of a random string, used so unknown usernames take as long as real ones.
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16, 1).toString('base64')}$${Buffer.alloc(64, 2).toString('base64')}`;
