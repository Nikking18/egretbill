import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeTurnstileSiteKey } from '../../components/TurnstileWidget';
import { isTurnstileConfigured, verifyTurnstile } from '../server/turnstile';

describe('Cloudflare Turnstile Siteverify', () => {
  const savedEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('skips verification cleanly in test/dev when TURNSTILE_SECRET_KEY is not set', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.VERCEL_ENV;
    delete process.env.TURNSTILE_STRICT;
    delete process.env.TURNSTILE_REQUIRED;
    expect(isTurnstileConfigured()).toBe(false);
    expect(await verifyTurnstile(undefined)).toBe(true);
  });

  it('fails closed when VERCEL_ENV is production and TURNSTILE_SECRET_KEY is missing', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    process.env.VERCEL_ENV = 'production';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(isTurnstileConfigured()).toBe(false);
    expect(await verifyTurnstile(undefined)).toBe(false);
    expect(await verifyTurnstile('any-token')).toBe(false);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('failing closed')
    );
  });

  it('fails closed when TURNSTILE_STRICT=true and TURNSTILE_SECRET_KEY is missing', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.VERCEL_ENV;
    process.env.TURNSTILE_STRICT = 'true';
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await verifyTurnstile(undefined)).toBe(false);
  });

  it('fails closed on Vercel preview when TURNSTILE_SECRET_KEY is unset unless TURNSTILE_ALLOW_UNCONFIGURED=true', async () => {
    delete process.env.TURNSTILE_SECRET_KEY;
    process.env.VERCEL_ENV = 'preview';
    delete process.env.TURNSTILE_STRICT;
    delete process.env.TURNSTILE_REQUIRED;
    delete process.env.TURNSTILE_ALLOW_UNCONFIGURED;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await verifyTurnstile(undefined)).toBe(false);

    process.env.TURNSTILE_ALLOW_UNCONFIGURED = 'true';
    expect(await verifyTurnstile(undefined)).toBe(true);
  });

  it('rejects missing or oversized tokens when configured', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret_test';
    expect(isTurnstileConfigured()).toBe(true);
    expect(await verifyTurnstile(undefined)).toBe(false);
    expect(await verifyTurnstile('')).toBe(false);
    expect(await verifyTurnstile('x'.repeat(2049))).toBe(false);
  });

  it('accepts valid siteverify response matching expected hostname and action', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret_test';
    process.env.TURNSTILE_HOSTNAMES = 'www.egretbill.com,egretbill.com';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          hostname: 'www.egretbill.com',
          action: 'guest_pdf',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    expect(await verifyTurnstile('tok_valid_123', '203.0.113.5')).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects localhost hostname replay or mismatched action in production', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret_test';
    process.env.TURNSTILE_HOSTNAMES = 'www.egretbill.com,egretbill.com';

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          hostname: 'localhost',
          action: 'guest_pdf',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    expect(await verifyTurnstile('tok_local_replay')).toBe(false);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: true,
          hostname: 'www.egretbill.com',
          action: 'wrong_action',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    expect(await verifyTurnstile('tok_wrong_action')).toBe(false);
  });

  it('fails closed on siteverify HTTP error or network failure', async () => {
    process.env.TURNSTILE_SECRET_KEY = 'secret_test';

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('error', { status: 502 }));
    expect(await verifyTurnstile('tok_502')).toBe(false);

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network timeout'));
    expect(await verifyTurnstile('tok_net_err')).toBe(false);
  });

  it('normalizeTurnstileSiteKey strips UTF-8 BOM and surrounding whitespace', () => {
    expect(normalizeTurnstileSiteKey('\uFEFF0x4AAAAAAG1fkxqfFMfvi7oN')).toBe(
      '0x4AAAAAAG1fkxqfFMfvi7oN'
    );
    expect(normalizeTurnstileSiteKey('\uFEFF\uFEFF  0x4TEST  \r\n')).toBe('0x4TEST');
    expect(normalizeTurnstileSiteKey('')).toBe('');
    expect(normalizeTurnstileSiteKey('  \uFEFF  ')).toBe('');
    expect(normalizeTurnstileSiteKey(undefined)).toBe('');
  });
});
