/**
 * Format adapters: turn an uploaded file into located text pages.
 *
 * Each adapter declares what it needs. Tools are detected at runtime, and a missing
 * one yields an actionable diagnostic instead of a silent failure, because the set of
 * installed tools differs between machines.
 *
 * External programs are invoked with argument arrays (never through a shell, except
 * for the operator-configured transcription command), so file names cannot inject commands.
 */
import { execFile, spawnSync } from 'node:child_process';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const ARCHIVE_TEXT_MAX_ENTRIES = 50;
const ARCHIVE_TEXT_MAX_BYTES = 512 * 1024;

const CODE_EXTS = [
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'java', 'c', 'h', 'cc', 'cpp', 'hpp', 'rs', 'go',
  'php', 'rb', 'cs', 'swift', 'kt', 'css', 'scss', 'sql', 'sh', 'toml', 'ini', 'xml', 'dockerfile',
];

/** @type {Map<string, boolean>} */
const toolCache = new Map();
export function hasTool(name) {
  if (!toolCache.has(name)) {
    const r = spawnSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' });
    toolCache.set(name, r.status === 0);
  }
  return toolCache.get(name);
}

export class ExtractError extends Error {
  /** @param {'unsupported'|'tool_missing'|'binary'|'empty'|'failed'} code */
  constructor(code, message) {
    super(message);
    this.name = 'ExtractError';
    this.code = code;
  }
}

/**
 * Formats handled by each adapter. `requires` lists tools that must be on PATH.
 * The media adapter also needs a configured transcription command (see missingReason).
 */
export const ADAPTERS = {
  text: { exts: ['txt', 'md', 'csv', 'tsv', 'json', 'yaml', 'yml', 'log', ...CODE_EXTS], requires: [] },
  html: { exts: ['html', 'htm'], requires: [] },
  pdf: { exts: ['pdf'], requires: ['pdftotext'] },
  pandoc: { exts: ['docx', 'odt', 'epub', 'rtf'], requires: ['pandoc'] },
  ocr: { exts: ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'bmp'], requires: ['tesseract'] },
  office: { exts: ['xlsx', 'pptx'], requires: ['unzip'] },
  archive: { exts: ['zip', 'tar', 'tgz'], requires: ['unzip'] },
  media: { exts: ['mp3', 'wav', 'm4a', 'flac', 'ogg', 'opus', 'mp4', 'mov', 'mkv', 'webm', 'avi'], requires: ['ffmpeg'], needsTranscriber: true },
};

export function adapterFor(ext) {
  for (const [name, a] of Object.entries(ADAPTERS)) {
    if (a.exts.includes(ext)) return { name, ...a };
  }
  return null;
}

/** Why an adapter cannot run right now, or null when it can. */
export function missingReason(adapter) {
  const missing = adapter.requires.filter((t) => !hasTool(t));
  if (missing.length) return `needs ${missing.map((t) => `"${t}"`).join(', ')}, which is not installed on this machine`;
  if (adapter.needsTranscriber && !transcriberCommand()) {
    return 'needs a speech-to-text engine: set NOVA_TRANSCRIBE_CMD to a command that prints a transcript for a WAV file';
  }
  return null;
}

/** Operator-configured command that prints a transcript for a WAV path given as its last argument. */
export function transcriberCommand() {
  return process.env.NOVA_TRANSCRIBE_CMD || null;
}

/** Capability report for the UI and diagnostics. Does not expose file contents. */
export function describeSupport() {
  return Object.entries(ADAPTERS).map(([name, a]) => {
    const reason = missingReason({ name, ...a });
    return {
      extractor: name,
      extensions: a.exts,
      requires: a.needsTranscriber ? [...a.requires, 'NOVA_TRANSCRIBE_CMD'] : a.requires,
      available: reason === null,
      reason,
    };
  });
}

/**
 * Extract located text pages from a file on disk.
 * @param {string} filePath
 * @param {string} ext lowercase extension without dot
 * @returns {Promise<{ extractor: string, pages: Array<{ locator: string, text: string }> }>}
 */
export async function extract(filePath, ext) {
  const adapter = adapterFor(ext);
  if (!adapter) {
    throw new ExtractError(
      'unsupported',
      `.${ext} files are not supported yet. Supported: ${Object.values(ADAPTERS).flatMap((a) => a.exts).map((e) => '.' + e).join(', ')}.`,
    );
  }
  const reason = missingReason({ name: adapter.name, ...adapter });
  if (reason) throw new ExtractError('tool_missing', `Reading .${ext} ${reason}.`);

  let pages;
  switch (adapter.name) {
    case 'text':
      pages = [{ locator: 'document', text: decodeText(await readFile(filePath)) }];
      break;
    case 'html':
      pages = [{ locator: 'document', text: stripHtml(decodeText(await readFile(filePath))) }];
      break;
    case 'pdf': {
      const out = await run('pdftotext', ['-layout', '-enc', 'UTF-8', filePath, '-']);
      pages = out.split('\f').map((text, i) => ({ locator: `page ${i + 1}`, text }));
      break;
    }
    case 'pandoc':
      pages = [{ locator: 'document', text: await run('pandoc', ['-t', 'plain', '--wrap=none', filePath]) }];
      break;
    case 'ocr': {
      const lang = process.env.NOVA_OCR_LANG ?? 'eng';
      pages = [{ locator: 'image', text: await run('tesseract', [filePath, 'stdout', '-l', lang]) }];
      break;
    }
    case 'office':
      pages = ext === 'xlsx' ? await readXlsx(filePath) : await readPptx(filePath);
      break;
    case 'archive':
      pages = await readArchive(filePath, ext);
      break;
    case 'media':
      pages = [{ locator: 'transcript', text: await transcribe(filePath) }];
      break;
    default:
      throw new ExtractError('unsupported', `No adapter for ${adapter.name}`);
  }

  pages = pages.map((p) => ({ locator: p.locator, text: normalizeWhitespace(p.text) })).filter((p) => p.text);
  if (pages.length === 0) throw new ExtractError('empty', 'No readable text was found in this file.');
  return { extractor: adapter.name, pages };
}

// ----- office documents (OOXML is a zip of XML parts) -----

async function readXlsx(file) {
  const names = (await run('unzip', ['-Z1', file])).split('\n');
  const shared = names.includes('xl/sharedStrings.xml')
    ? parseSharedStrings(await run('unzip', ['-p', file, 'xl/sharedStrings.xml']))
    : [];
  const workbook = await run('unzip', ['-p', file, 'xl/workbook.xml']);
  const sheetNames = [...workbook.matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => decodeXml(m[1]));
  const sheetParts = names
    .map((n) => /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(n))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]));

  const pages = [];
  for (let i = 0; i < sheetParts.length; i++) {
    const xml = await run('unzip', ['-p', file, sheetParts[i][0]]);
    const label = `sheet ${sheetNames[i] ?? i + 1}`;
    const rows = [];
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const type = /\bt="([^"]+)"/.exec(c[1])?.[1];
        const body = c[2] ?? '';
        let value = '';
        if (type === 's') {
          value = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? -1)] ?? '';
        } else if (type === 'inlineStr') {
          value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join('');
        } else {
          value = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
        }
        if (value !== '') cells.push(value);
      }
      if (cells.length) rows.push(cells.join(' | '));
    }
    pages.push({ locator: label, text: rows.join('\n') });
  }
  if (pages.length === 0) throw new ExtractError('empty', 'This workbook has no sheets with data.');
  return pages;
}

function parseSharedStrings(xml) {
  return [...xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((si) =>
    [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(''),
  );
}

async function readPptx(file) {
  const names = (await run('unzip', ['-Z1', file])).split('\n');
  const slides = names
    .map((n) => /^ppt\/slides\/slide(\d+)\.xml$/.exec(n))
    .filter(Boolean)
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  const pages = [];
  for (const [entry, n] of slides) {
    const xml = await run('unzip', ['-p', file, entry]);
    const paragraphs = [...xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)].map((p) =>
      [...p[1].matchAll(/<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g)].map((t) => decodeXml(t[1])).join(''),
    );
    pages.push({ locator: `slide ${n}`, text: paragraphs.join('\n') });
  }
  if (pages.length === 0) throw new ExtractError('empty', 'This presentation has no slides with text.');
  return pages;
}

// ----- archives: a listing plus the text of small text-like members -----

async function readArchive(file, ext) {
  const list = ext === 'zip'
    ? (await run('unzip', ['-Z1', file])).split('\n').filter(Boolean)
    : (await run('tar', ['-tf', file])).split('\n').filter((n) => n && !n.endsWith('/'));
  const pages = [{ locator: 'listing', text: list.join('\n') }];

  const readable = list.filter((n) => /\.(txt|md|csv|json|ya?ml|log|html?|xml|tsv|ini|toml|py|js|ts|java|c|cpp|go|rs|sql|sh)$/i.test(n));
  for (const name of readable.slice(0, ARCHIVE_TEXT_MAX_ENTRIES)) {
    const args = ext === 'zip' ? ['-p', file, name] : ['-xOf', file, name];
    const cmd = ext === 'zip' ? 'unzip' : 'tar';
    const buf = await runBuffer(cmd, args);
    if (buf.length > ARCHIVE_TEXT_MAX_BYTES || buf.subarray(0, 8192).includes(0)) continue;
    pages.push({ locator: `entry ${name}`, text: new TextDecoder().decode(buf) });
  }
  return pages;
}

// ----- media: extract audio with ffmpeg, then hand it to the configured transcriber -----

async function transcribe(file) {
  const cmd = transcriberCommand();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-audio-'));
  try {
    const wav = path.join(dir, 'audio.wav');
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', wav]);
    // The operator's command is trusted configuration; the WAV path is passed as an argument.
    return await new Promise((resolve, reject) => {
      execFile('sh', ['-c', `${cmd} "$1"`, 'sh', wav], { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) reject(new ExtractError('failed', `Transcription failed: ${(stderr || err.message).split('\n')[0].slice(0, 200)}`));
        else resolve(stdout);
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ----- helpers -----

function run(cmd, args) {
  return runBuffer(cmd, args).then((b) => b.toString('utf8'));
}

function runBuffer(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (err) {
        reject(new ExtractError('failed', `${cmd} failed: ${String(stderr || err.message).split('\n')[0].slice(0, 200)}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

/** Decode UTF-8 text; refuse binary content that happens to have a text extension. */
export function decodeText(buf) {
  if (buf.subarray(0, 8192).includes(0)) {
    throw new ExtractError('binary', 'This file looks binary, not text, so it cannot be read as text.');
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buf).replace(/^﻿/, '');
}

export function stripHtml(html) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ');
}

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

function normalizeWhitespace(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Split pages into retrieval chunks of roughly `size` characters, breaking on
 * paragraph boundaries where possible. Each chunk keeps its page locator.
 * @param {Array<{locator: string, text: string}>} pages
 * @param {number} [size]
 */
export const CHUNKER_VERSION = 2;
export const CHUNK_OVERLAP = 150;

export function chunkPages(pages, size = 1000, overlap = CHUNK_OVERLAP) {
  // The overlap is budgeted inside `size`, so every chunk still respects the size limit.
  const body = overlap > 0 ? size - overlap : size;
  const chunks = [];
  const pageStart = []; // index in `chunks` where each page's chunks begin
  for (const page of pages) {
    pageStart.push(chunks.length);
    const paras = page.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    let buf = '';
    const flush = () => {
      if (buf.trim()) chunks.push({ locator: page.locator, text: buf.trim() });
      buf = '';
    };
    for (let para of paras) {
      while (para.length > body) {
        // Hard-split an oversized paragraph at a word boundary near `size`.
        let cut = para.lastIndexOf(' ', body);
        if (cut < body / 2) cut = body;
        if (buf) flush();
        chunks.push({ locator: page.locator, text: para.slice(0, cut).trim() });
        para = para.slice(cut).trim();
      }
      if (buf && buf.length + para.length + 2 > body) flush();
      buf = buf ? `${buf}\n\n${para}` : para;
    }
    flush();
  }
  // Each chunk after the first repeats the end of the one before it (same page only),
  // so a passage that crosses a boundary is still retrievable whole.
  if (overlap > 0) {
    for (let p = 0; p < pageStart.length; p++) {
      const from = pageStart[p];
      const to = p + 1 < pageStart.length ? pageStart[p + 1] : chunks.length;
      for (let i = from + 1; i < to; i++) {
        const tail = overlapTail(chunks[i - 1].text, overlap - 1); // -1 leaves room for the joining space
        if (tail) chunks[i] = { ...chunks[i], text: `${tail} ${chunks[i].text}` };
      }
    }
  }
  return chunks;
}

/** The last `n` characters of `text`, starting at a word boundary when one is near. */
function overlapTail(text, n) {
  if (text.length <= n) return text;
  const raw = text.slice(text.length - n);
  const space = raw.search(/\s/);
  const tail = space > 0 && space < n / 2 ? raw.slice(space + 1) : raw;
  return tail.trim();
}
