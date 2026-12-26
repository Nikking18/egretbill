import { readFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Bricolage_Grotesque: () => ({ variable: '--font-display' }),
  Figtree: () => ({ variable: '--font-sans' }),
  Instrument_Serif: () => ({ variable: '--font-serif' }),
  Martian_Mono: () => ({ variable: '--font-mono' }),
}));

import manifest from '../../app/manifest';
import { metadata as layoutMetadata, viewport as layoutViewport } from '../../app/layout';
import { metadata as toolsMetadata } from '../../app/tools/page';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('VOLT LEDGER Brand Assets, Favicon, OG Cards & SEO', () => {
  it('ships a valid multi-resolution public/favicon.ico bundling 16x16, 32x32, and 48x48 PNG frames', () => {
    const ico = readFileSync(path.join(REPO_ROOT, 'public/favicon.ico'));
    expect(ico.subarray(0, 4).toString('hex')).toBe('00000100');
    const count = ico.readUInt16LE(4);
    expect(count).toBe(3);

    const dims: number[] = [];
    for (let i = 0; i < count; i++) {
      const entryOffset = 6 + i * 16;
      const w = ico.readUInt8(entryOffset) || 256;
      const h = ico.readUInt8(entryOffset + 1) || 256;
      const byteSize = ico.readUInt32LE(entryOffset + 8);
      const dataOffset = ico.readUInt32LE(entryOffset + 12);
      expect(w).toBe(h);
      dims.push(w);
      // Verify embedded payload starts with PNG magic header
      expect(ico.subarray(dataOffset, dataOffset + 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(dataOffset + byteSize).toBeLessThanOrEqual(ico.length);
    }
    expect(dims).toEqual([16, 32, 48]);
  });

  it('ships crisp app/apple-icon.png (180x180 opaque), public/icon-192.png (192x192), and 512x512 app/public PNGs', async () => {
    const appleMeta = await sharp(path.join(REPO_ROOT, 'app/apple-icon.png')).metadata();
    expect(appleMeta.width).toBe(180);
    expect(appleMeta.height).toBe(180);
    expect(appleMeta.format).toBe('png');
    expect(appleMeta.hasAlpha).toBe(false);

    const icon192Meta = await sharp(path.join(REPO_ROOT, 'public/icon-192.png')).metadata();
    expect(icon192Meta.width).toBe(192);
    expect(icon192Meta.height).toBe(192);
    expect(icon192Meta.format).toBe('png');

    for (const rel of ['app/icon.png', 'public/favicon.png']) {
      const meta = await sharp(path.join(REPO_ROOT, rel)).metadata();
      expect(meta.width, rel).toBe(512);
      expect(meta.height, rel).toBe(512);
      expect(meta.format, rel).toBe('png');
    }
  });

  it('configures app/manifest.ts with VOLT LEDGER theme colors and matching icon entries', () => {
    const m = manifest();
    expect(m.theme_color).toBe('#112A1F');
    expect(m.background_color).toBe('#F5F8F5');
    expect(m.description).toMatch(/0% platform fees/i);
    expect(m.description).toMatch(/18 ISO currencies/i);
    expect(m.icons).toEqual([
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/favicon.png', sizes: '512x512', type: 'image/png' },
    ]);
  });

  it('uses VOLT LEDGER colors and static Node runtime for OG and Twitter social images', () => {
    const ogSrc = readRepoFile('app/opengraph-image.tsx');
    const twSrc = readRepoFile('app/twitter-image.tsx');

    expect(ogSrc).toContain('#112A1F');
    expect(ogSrc).toContain('#9FE870');
    expect(ogSrc).not.toMatch(/#0F172A/i);
    expect(ogSrc).toContain('0% PLATFORM FEE.');
    expect(ogSrc).toContain('100% YOURS.');
    expect(ogSrc).toContain('INV-2048');
    expect(ogSrc).not.toMatch(/runtime\s*=\s*['"]edge['"]/);
    expect(twSrc).not.toMatch(/runtime\s*=\s*['"]edge['"]/);
    expect(ogSrc).toMatch(/0% platform fee/i);
    expect(twSrc).toMatch(/0% platform fee/i);
  });

  it('keeps /tools metadata concise (<=60 title, <=155 desc) and uses VOLT LEDGER dark banners', () => {
    const title = String(toolsMetadata.title ?? '');
    const desc = String(toolsMetadata.description ?? '');
    expect(title.length, `tools title: ${title}`).toBeLessThanOrEqual(60);
    expect(desc.length, `tools desc: ${desc}`).toBeLessThanOrEqual(155);

    const toolsSrc = readRepoFile('app/tools/page.tsx');
    expect(toolsSrc).toContain('bg-[#112A1F]');
    expect(toolsSrc).toContain('bg-[#9FE870]');
    expect(toolsSrc).not.toMatch(/#0F172A/i);
    expect(toolsSrc).not.toContain('bg-emerald-500');
  });

  it('exports VOLT LEDGER viewport themeColor, apple-icon.png, 0% platform fee copy, and X sameAs in app/layout.tsx', () => {
    expect(layoutViewport.themeColor).toBe('#112A1F');
    const title = String(layoutMetadata.title ?? '');
    expect(title.length, `root title: ${title}`).toBeLessThanOrEqual(60);
    expect(title).toContain('0% Platform Fee');
    expect(String(layoutMetadata.description ?? '')).toMatch(/0% platform fee/i);
    expect(String(layoutMetadata.openGraph?.description ?? '')).toMatch(/0% platform fee/i);
    expect(String(layoutMetadata.twitter?.description ?? '')).toMatch(/0% platform fee/i);

    const layoutSrc = readRepoFile('app/layout.tsx');
    expect(layoutSrc).toContain("url: '/apple-icon.png'");
    expect(layoutSrc).toContain('https://x.com/nikhilkhanpara');
    expect(layoutSrc).not.toMatch(/0% fees/i);
  });
});
