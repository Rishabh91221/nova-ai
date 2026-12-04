/**
 * Research: add web pages to the library and search the web through a configured provider.
 *
 * Fetching a URL means the server connects to an address the user typed, so it is guarded:
 *  - only http and https are allowed;
 *  - every resolved address must be public unless NOVA_ALLOW_PRIVATE_URLS is set
 *    (this blocks loopback, LAN and cloud-metadata addresses);
 *  - redirects are followed manually and each hop is checked again;
 *  - time and size are capped.
 *
 * Search uses a SearXNG-compatible JSON endpoint (NOVA_SEARCH_URL). Without one,
 * search reports that it is not configured instead of pretending to work.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { stripHtml, decodeText } from '../files/extract.js';

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;

export class ResearchError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ResearchError';
    this.status = status;
  }
}

/** True for addresses a server should not fetch from by default. */
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      a >= 224 // multicast and reserved
    );
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
  }
  return true; // not an IP address: refuse
}

export class ResearchService {
  /**
   * @param {{
   *   files: import('../files/files-service.js').FilesService,
   *   searchUrl?: string|null,
   *   allowPrivate?: boolean,
   *   lookup?: (host: string) => Promise<string[]>,
   *   fetchImpl?: typeof fetch,
   * }} deps
   */
  constructor({ files, searchUrl = null, allowPrivate = false, lookup, fetchImpl = fetch }) {
    this.files = files;
    this.searchUrl = searchUrl;
    this.allowPrivate = allowPrivate;
    this.lookup = lookup ?? (async (host) => (await dns.lookup(host, { all: true })).map((a) => a.address));
    this.fetch = fetchImpl;
  }

  /** Validate a URL and every address it resolves to. Throws ResearchError when unsafe. */
  async assertSafeUrl(raw) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new ResearchError('That is not a valid URL.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new ResearchError('Only http and https URLs can be added.');
    }
    if (url.username || url.password) throw new ResearchError('URLs with embedded credentials are not allowed.');
    if (!this.allowPrivate) {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      const addresses = net.isIP(host) ? [host] : await this.lookup(host).catch(() => []);
      if (addresses.length === 0) throw new ResearchError(`Could not resolve ${url.hostname}.`);
      if (addresses.some(isPrivateAddress)) {
        throw new ResearchError('That address is on a private network, which Nova does not fetch from by default.');
      }
    }
    return url;
  }

  /**
   * Fetch a page, store its original, and index its text.
   * @returns {Promise<{ file: object, created: boolean }>}
   */
  async addUrl(raw, userId) {
    let url = await this.assertSafeUrl(raw);
    let res;
    for (let hop = 0; ; hop++) {
      res = await this.fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { 'user-agent': 'NovaAI/0.2 (+local research)', accept: 'text/html,text/plain,text/markdown;q=0.9' },
      });
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop >= MAX_REDIRECTS) throw new ResearchError('Too many redirects.');
        url = await this.assertSafeUrl(new URL(location, url).href);
        continue;
      }
      break;
    }
    if (!res.ok) throw new ResearchError(`The page returned HTTP ${res.status}.`, 502);

    const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const isHtml = type === 'text/html' || type === 'application/xhtml+xml';
    const isText = type === 'text/plain' || type === 'text/markdown';
    if (!isHtml && !isText) throw new ResearchError(`Pages of type ${type || 'unknown'} are not supported.`, 415);

    const buffer = await readCapped(res, MAX_BYTES);
    const name = isHtml ? `${titleOf(buffer) ?? url.hostname}.html` : `${url.hostname}${url.pathname.replace(/\/$/, '') || ''}`.replace(/[^\w.\- ]+/g, '_').slice(0, 120) + (type === 'text/markdown' ? '.md' : '.txt');
    return this.files.upload({ name, buffer, sourceUrl: url.href, userId });
  }

  /**
   * Web search through the configured SearXNG-compatible endpoint.
   * @returns {Promise<Array<{title: string, url: string, snippet: string}>>}
   */
  async search(query, limit = 8) {
    if (!this.searchUrl) {
      throw new ResearchError('Web search is not configured. Set NOVA_SEARCH_URL to a SearXNG-compatible JSON endpoint.', 501);
    }
    const q = String(query ?? '').trim();
    if (!q) throw new ResearchError('Enter something to search for.');
    const url = new URL(this.searchUrl);
    url.searchParams.set('q', q);
    url.searchParams.set('format', 'json');
    const res = await this.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!res.ok) throw new ResearchError(`The search provider returned HTTP ${res.status}.`, 502);
    const data = await res.json();
    return (data.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? r.url ?? ''),
      url: String(r.url ?? ''),
      snippet: String(r.content ?? '').slice(0, 300),
    })).filter((r) => r.url);
  }
}

async function readCapped(res, max) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new ResearchError('The page is larger than 5 MB.', 413);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function titleOf(buffer) {
  const html = decodeText(buffer.subarray(0, 64 * 1024));
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return null;
  return stripHtml(m[1]).replace(/\s+/g, ' ').trim().replace(/[^\w.\- ]+/g, '_').slice(0, 120) || null;
}
