import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '../../next.config';
import { sanitizeBackupPayload } from '../invoiceDefaults';

const REPO_ROOT = path.resolve(__dirname, '../..');

describe('Phase 2 Security Audit Remediation — Group D', () => {
  it('D07-03 / D10-03 / D17-INFO-02: next.config.ts sets productionBrowserSourceMaps: false, no-store on /api/:path*, and sandbox CSP on attachment/receipt routes', async () => {
    expect(nextConfig.productionBrowserSourceMaps).toBe(false);

    const headers = await nextConfig.headers!();
    const apiRule = headers.find((r) => r.source === '/api/:path*');
    expect(apiRule).toBeDefined();
    expect(apiRule?.headers).toEqual(
      expect.arrayContaining([
        { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        { key: 'Cache-Control', value: 'no-store' },
      ])
    );

    for (const sandboxSource of [
      '/api/v1/logo',
      '/api/v1/invoices/:id/attachments/:attachmentId',
      '/api/i/:token/attachments/:attachmentId',
      '/api/v1/expenses/:id/receipt',
    ]) {
      const rule = headers.find((r) => r.source === sandboxSource);
      expect(rule, `missing sandbox CSP rule for ${sandboxSource}`).toBeDefined();
      expect(rule?.headers).toEqual(
        expect.arrayContaining([
          { key: 'Content-Security-Policy', value: "default-src 'none'; sandbox" },
        ])
      );
    }

    const rootCsp =
      headers[0]?.headers.find((h) => h.key === 'Content-Security-Policy')?.value || '';
    expect(rootCsp).toContain('font-src');
    expect(rootCsp).toContain('style-src');
  });

  it('D10-02: public/sw.js skips Set-Cookie and Vary: Cookie responses and clears egretbill-* caches on CLEAR_CACHES', async () => {
    const swCode = fs.readFileSync(path.join(REPO_ROOT, 'public/sw.js'), 'utf8');
    const listeners = new Map<string, (event: unknown) => void>();
    const deletedCaches: string[] = [];
    const putCalls: string[] = [];
    const existingKeys = ['egretbill-shell-v2', 'egretbill-shell-v1', 'unrelated-cache'];

    const fetchMock = vi.fn(async (req: { url: string }) => {
      const u = new URL(req.url);
      if (u.searchParams.get('mode') === 'set-cookie') {
        return new Response('<html>ok</html>', {
          status: 200,
          headers: {
            'cache-control': 'public, max-age=300',
            'set-cookie': 'session=secret; HttpOnly',
          },
        });
      }
      if (u.searchParams.get('mode') === 'vary-cookie') {
        return new Response('<html>ok</html>', {
          status: 200,
          headers: {
            'cache-control': 'public, max-age=300',
            vary: 'Accept-Encoding, Cookie',
          },
        });
      }
      return new Response('<html>ok</html>', {
        status: 200,
        headers: { 'cache-control': 'public, max-age=300' },
      });
    });

    const cachesMock = {
      keys: vi.fn(async () => existingKeys),
      delete: vi.fn(async (k: string) => {
        deletedCaches.push(k);
        return true;
      }),
      open: vi.fn(async () => ({
        put: vi.fn(async (req: { url: string }) => {
          putCalls.push(req.url);
        }),
      })),
      match: vi.fn(async () => undefined),
    };

    vm.runInNewContext(swCode, {
      self: {
        location: { origin: 'https://www.egretbill.com' },
        skipWaiting: vi.fn(),
        clients: { claim: vi.fn(async () => undefined) },
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          listeners.set(type, fn);
        },
      },
      caches: cachesMock,
      fetch: fetchMock,
      URL,
      Response,
      Promise,
    });

    const fetchHandler = listeners.get('fetch');
    expect(fetchHandler).toBeDefined();

    const dispatchNavigate = async (pathnameWithQuery: string) => {
      let respondedWith: Promise<Response> | undefined;
      fetchHandler!({
        request: {
          method: 'GET',
          mode: 'navigate',
          url: `https://www.egretbill.com${pathnameWithQuery}`,
        },
        respondWith: (p: Promise<Response>) => {
          respondedWith = p;
        },
      });
      if (respondedWith) await respondedWith;
      await new Promise((r) => setTimeout(r, 0));
    };

    await dispatchNavigate('/pricing?mode=set-cookie');
    await dispatchNavigate('/pricing?mode=vary-cookie');
    expect(putCalls).toEqual([]);

    await dispatchNavigate('/pricing');
    expect(putCalls).toEqual(['https://www.egretbill.com/pricing']);

    const messageHandler = listeners.get('message');
    expect(messageHandler).toBeDefined();
    const waitPromises: Promise<unknown>[] = [];
    messageHandler!({
      data: { type: 'CLEAR_CACHES' },
      waitUntil: (p: Promise<unknown>) => waitPromises.push(p),
    });
    await Promise.all(waitPromises);
    expect(deletedCaches).toEqual(['egretbill-shell-v2', 'egretbill-shell-v1']);

    const authBridgeSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'components/AuthBridgeProvider.tsx'),
      'utf8'
    );
    expect(authBridgeSrc).toContain('CLEAR_CACHES');
    expect(authBridgeSrc).toContain('window.caches.delete');
  });

  it('D05-04: sanitizeBackupPayload validates logoUrl and logoBase64 and blocks SVG/XSS/javascript payloads', () => {
    const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const validWebp = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';

    const okHttps = sanitizeBackupPayload({
      businessProfile: {
        name: 'Acme Studio',
        logoUrl: 'https://cdn.example.com/logo.png',
        logoBase64: validPng,
      },
    });
    expect(okHttps.sanitized.businessProfile?.logoUrl).toBe('https://cdn.example.com/logo.png');
    expect(okHttps.sanitized.businessProfile?.logoBase64).toBe(validPng);

    const okDataUrl = sanitizeBackupPayload({
      businessProfile: {
        name: 'Acme Studio',
        logoUrl: validWebp,
        logoBase64: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
      },
    });
    expect(okDataUrl.sanitized.businessProfile?.logoUrl).toBe(validWebp);
    expect(okDataUrl.sanitized.businessProfile?.logoBase64).toBe(
      'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/'
    );

    const okRelativeApi = sanitizeBackupPayload({
      businessProfile: {
        name: 'Acme Studio',
        logoUrl: '/api/v1/logo?v=123',
      },
    });
    expect(okRelativeApi.sanitized.businessProfile?.logoUrl).toBe('/api/v1/logo?v=123');

    const maliciousPayloads = [
      'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
      'data:image/svg+xml,<svg onload=alert(1)>',
      'javascript:alert(1)',
      '<script>alert(1)</script>',
      '<html><body>bad</body></html>',
      'vbscript:msgbox(1)',
      'https://user:pass@evil.com/logo.png',
    ];

    for (const bad of maliciousPayloads) {
      const res = sanitizeBackupPayload({
        businessProfile: {
          name: 'Evil Corp',
          logoUrl: bad,
          logoBase64: bad,
        },
      });
      expect(res.sanitized.businessProfile?.logoUrl, `logoUrl should reject ${bad}`).toBeNull();
      expect(res.sanitized.businessProfile?.logoBase64, `logoBase64 should reject ${bad}`).toBe('');
      expect(res.warnings.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('D20-01 / D20-03: security.txt Policy points to /security and /dpa Last updated aligns with Version v2.1', () => {
    const secTxt = fs.readFileSync(
      path.join(REPO_ROOT, 'public/.well-known/security.txt'),
      'utf8'
    );
    expect(secTxt).toContain('Policy: https://www.egretbill.com/security');
    expect(secTxt).not.toContain('Policy: https://www.egretbill.com/dpa');

    const dpaSrc = fs.readFileSync(path.join(REPO_ROOT, 'app/dpa/page.tsx'), 'utf8');
    expect(dpaSrc).toContain("const VERSION_LABEL = 'v2.1 — December 31, 2026'");
    expect(dpaSrc).toContain('Version / Last updated: {VERSION_LABEL}');
  });

  it('D11-04 / D13-04 / D16-01: .env.example removes Stripe & outdated pricing, documents active vars, and stale bun.lock is gone', () => {
    const envExample = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
    expect(envExample).not.toMatch(/STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|Stripe Connect/i);
    expect(envExample).not.toContain('$10/mo');
    expect(envExample).not.toContain('$19.99/mo');
    for (const requiredVar of [
      'CRON_SECRET=""',
      'NEXT_PUBLIC_APP_URL=',
      'TURNSTILE_HOSTNAMES=""',
      'INBOUND_ROUTING_SECRET=""',
      'DODO_DISCOUNT_SAVE_MONTHLY=""',
      'DODO_DISCOUNT_SAVE_YEARLY=""',
    ]) {
      expect(envExample).toContain(requiredVar);
    }

    expect(fs.existsSync(path.join(REPO_ROOT, 'bun.lock'))).toBe(false);
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    expect(readme).not.toMatch(/\bbun\b/i);
  });
});
