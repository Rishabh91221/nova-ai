#!/usr/bin/env node
/**
 * Writes capacitor.config.json from NOVA_SERVER_URL. The app opens the Nova workspace served by
 * that server, so the phone must be able to reach it. Use https (for example through Tailscale
 * Serve or a reverse proxy). Plain http is allowed only for private network addresses, for testing.
 *
 *   NOVA_SERVER_URL=https://nova.example.ts.net npm run sync
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

/** True for loopback, link-local and private IPv4 ranges, and for localhost. */
export function isPrivateHost(hostname) {
  if (hostname === 'localhost') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(hostname);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** Build the Capacitor configuration for a server URL. Throws a readable Error when the URL is unusable. */
export function buildConfig(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('NOVA_SERVER_URL is not a valid URL, e.g. https://nova.example.ts.net');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw new Error('Use https://. Plain http is allowed only for private network addresses.');
  }
  return {
    appId: 'ai.nova.workspace',
    appName: 'Nova AI',
    webDir: 'www',
    server: {
      url: url.origin,
      cleartext: url.protocol === 'http:',
      androidScheme: 'https',
    },
  };
}

// Command-line entry point.
if (import.meta.url === `file://${process.argv[1]}`) {
  let config;
  try {
    config = buildConfig(process.env.NOVA_SERVER_URL ?? '');
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  fs.writeFileSync(path.join(root, 'capacitor.config.json'), `${JSON.stringify(config, null, 2)}\n`);
  // Capacitor needs a web directory to exist. The app itself loads from server.url.
  fs.mkdirSync(path.join(root, 'www'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'www', 'index.html'),
    '<!doctype html><meta charset="utf-8"><title>Nova AI</title><p>Connecting to your Nova server.</p>\n',
  );
  console.log(`Configured: the app opens ${config.server.url}`);
}
