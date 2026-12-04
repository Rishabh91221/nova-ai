#!/usr/bin/env node
/**
 * Manage accounts from the command line.
 *
 *   npm run user -- create <username> [--admin]   create an account (password from stdin or NOVA_PASSWORD)
 *   npm run user -- list                          list accounts
 *
 * The password is read from standard input when piped, or from NOVA_PASSWORD. It is never
 * accepted as a command-line argument, where it would appear in shell history and process lists.
 */
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { AccountService } from './modules/auth/accounts.js';

async function readPassword() {
  if (process.env.NOVA_PASSWORD) return process.env.NOVA_PASSWORD;
  if (process.stdin.isTTY) {
    console.error('Set NOVA_PASSWORD or pipe the password on standard input (it is not echoed when typed).');
    process.exit(2);
  }
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

const args = process.argv.slice(2);
const config = loadConfig();
const db = openDatabase(config.dbFile);
const accounts = new AccountService(db);

try {
  if (args[0] === 'create' && args[1]) {
    const user = await accounts.createUser({
      username: args[1],
      password: await readPassword(),
      role: args.includes('--admin') || !accounts.hasUsers() ? 'admin' : 'user',
    });
    console.log(`Created ${user.role} account "${user.username}".`);
  } else if (args[0] === 'list') {
    for (const u of accounts.listUsers()) console.log(`${u.role}\t${u.username}`);
  } else {
    console.error('Usage: npm run user -- create <username> [--admin] | list');
    process.exitCode = 2;
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  db.close();
}
