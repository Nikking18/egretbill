import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStoreZip, parseStoreZipEntries } from '../lib/server/zipWriter.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.join(REPO_ROOT, 'extensions', 'chrome-quick-invoice');
const MANIFEST = JSON.parse(readFileSync(path.join(SOURCE_DIR, 'manifest.json'), 'utf8'));
if (!MANIFEST.version || typeof MANIFEST.version !== 'string') {
  throw new Error('Missing or invalid version in manifest.json');
}
const OUTPUT_ZIP = path.join(
  'C:',
  'Users',
  'nikhi',
  'Documents',
  'EgretBill-Chrome-Extension',
  'READY-TO-UPLOAD',
  `egretbill-quick-invoice-v${MANIFEST.version}.zip`,
);

const EXTENSION_FILES = [
  'manifest.json',
  'background.js',
  'popup/popup.html',
  'popup/popup.css',
  'popup/popup.js',
  'shared/parser.js',
  'icons/icon-16.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function readSourceFiles() {
  return EXTENSION_FILES.map((relPath) => {
    const absPath = path.join(SOURCE_DIR, ...relPath.split('/'));
    const data = readFileSync(absPath);
    const { mtime } = statSync(absPath);
    return { name: relPath, data, mtime, hash: sha256(data) };
  });
}

function verifyZip(zipPath, sources) {
  const zipBuf = readFileSync(zipPath);
  if (zipBuf.includes(Buffer.from('CHROMEWEBSTORE.md'))) {
    throw new Error('Verification failed: CHROMEWEBSTORE.md found in ZIP archive');
  }

  const parsed = parseStoreZipEntries(zipBuf);
  if (parsed.length !== EXTENSION_FILES.length) {
    throw new Error(`Expected ${EXTENSION_FILES.length} ZIP entries, found ${parsed.length}`);
  }

  const byName = new Map(parsed.map((entry) => [entry.name, entry]));
  for (const entry of parsed) {
    if (entry.name.includes('\\')) {
      throw new Error(`Backslash found in ZIP entry name: ${entry.name}`);
    }
    if (entry.name.toLowerCase().includes('chromewebstore')) {
      throw new Error(`Forbidden entry found in ZIP: ${entry.name}`);
    }
  }

  const results = sources.map((src) => {
    const entry = byName.get(src.name);
    if (!entry) {
      throw new Error(`Missing ZIP entry: ${src.name}`);
    }
    const zipHash = sha256(entry.data);
    if (zipHash !== src.hash) {
      throw new Error(`SHA-256 mismatch for ${src.name}: zip=${zipHash} src=${src.hash}`);
    }
    return { name: src.name, bytes: entry.data.byteLength, sha256: zipHash };
  });

  console.log(`ZIP verified: ${zipPath} (${zipBuf.byteLength} bytes, ${results.length}/9 SHA-256 match)`);
  for (const row of results) {
    console.log(`  OK  ${row.name.padEnd(20)} ${String(row.bytes).padStart(6)} B  sha256:${row.sha256}`);
  }
}

const sources = readSourceFiles();
if (!process.argv.includes('--verify')) {
  const zipBuf = createStoreZip(sources);
  mkdirSync(path.dirname(OUTPUT_ZIP), { recursive: true });
  writeFileSync(OUTPUT_ZIP, zipBuf);
}
verifyZip(OUTPUT_ZIP, sources);
