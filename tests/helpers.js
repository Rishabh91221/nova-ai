/**
 * Shared test helpers for accounts. Tests run the real HTTP server and sign in as a real
 * account, so the authentication path is exercised rather than bypassed.
 */
export const PASSWORD = 'correct horse battery';

/**
 * Create the first account (an admin), sign in, and attach its token to every request this
 * test process makes to `base`. Call `restore()` to remove the shim.
 */
export async function signIn(srv, base, username = 'tester') {
  await srv.accounts.createUser({ username, password: PASSWORD, role: 'admin' });
  const { token, user } = await srv.accounts.login(username, PASSWORD);
  const real = globalThis.fetch;
  globalThis.fetch = (url, init = {}) => {
    if (!String(url).startsWith(base)) return real(url, init);
    return real(url, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` } });
  };
  return { token, user, restore: () => { globalThis.fetch = real; } };
}

/** Insert an owner row for service-level tests that bypass HTTP (foreign keys require it). */
export function ownerIn(db, id = 'owner-1') {
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'unused', 'user', ?)")
    .run(id, id, new Date().toISOString());
  return id;
}
