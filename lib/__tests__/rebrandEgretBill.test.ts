import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Bricolage_Grotesque: () => ({ variable: '--font-display' }),
  Figtree: () => ({ variable: '--font-sans' }),
  Instrument_Serif: () => ({ variable: '--font-serif' }),
  Martian_Mono: () => ({ variable: '--font-mono' }),
}));

import { getClerkCspOrigins, getClerkCspOriginsFromKey } from '../clerkCsp';
import manifest from '../../app/manifest';
import { metadata as layoutMetadata } from '../../app/layout';
import nextConfig from '../../next.config';

const REPO_ROOT = path.resolve(__dirname, '../..');

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('EgretBill rebrand & zero-downtime Clerk CSP helper', () => {
  it('derives Clerk CSP origins from valid pk_live_ and pk_test_ keys and rejects invalid input', () => {
    const liveKey = `pk_live_${Buffer.from('clerk.example-live.test$', 'utf8').toString('base64')}`;
    expect(getClerkCspOriginsFromKey(liveKey)).toEqual([
      'https://clerk.example-live.test',
      'https://accounts.example-live.test',
    ]);

    const testKey = `pk_test_${Buffer.from('warm-egret-12.clerk.accounts.dev$', 'utf8').toString('base64')}`;
    expect(getClerkCspOriginsFromKey(testKey)).toEqual([
      'https://warm-egret-12.clerk.accounts.dev',
    ]);

    expect(getClerkCspOriginsFromKey(undefined)).toEqual([]);
    expect(getClerkCspOriginsFromKey('')).toEqual([]);
    expect(getClerkCspOriginsFromKey('not_a_clerk_key')).toEqual([]);
    expect(getClerkCspOriginsFromKey(`pk_live_${Buffer.from('bad host/path$', 'utf8').toString('base64')}`)).toEqual([]);

    const merged = getClerkCspOrigins(liveKey);
    expect(merged).toContain('https://clerk.egretbill.com');
    expect(merged).toContain('https://accounts.egretbill.com');
    expect(merged).toContain('https://clerk.example-live.test');
    expect(merged).toContain('https://accounts.example-live.test');
    expect(new Set(merged).size).toBe(merged.length);
  });

  it('keeps zero legacy brand strings in core config, metadata, manifest, and OG files', async () => {
    for (const rel of [
      'next.config.ts',
      'app/layout.tsx',
      'app/opengraph-image.tsx',
      'app/twitter-image.tsx',
      'app/manifest.ts',
    ]) {
      const src = readRepoFile(rel);
      expect(src, rel).not.toMatch(/freeinvoice|free-invoice-generator/i);
    }

    expect(layoutMetadata.verification?.google).toBe('rjwcAI5BxBAP2_FSZhm98CBFA_NH-p1mbQM2azpEjxs');
    expect(String(layoutMetadata.title)).toBe('EgretBill — Invoice & Billing Software, 0% Platform Fee');
    expect(manifest().name).toBe('EgretBill — 0% Platform Fee Invoice & Billing');
    expect(manifest().short_name).toBe('EgretBill');

    const redirects = (await nextConfig.redirects?.()) ?? [];
    expect(redirects).toEqual([
      {
        source: '/tools/freelance-invoice-generator',
        destination: '/tools/invoice-generator-freelancer',
        permanent: true,
      },
    ]);
  });
});
