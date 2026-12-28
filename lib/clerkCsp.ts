const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const BASE_CLERK_CSP_ORIGINS = [
  'https://*.clerk.accounts.dev',
  'https://clerk.egretbill.com',
  'https://accounts.egretbill.com',
] as const;

export function getClerkCspOriginsFromKey(pk?: string): string[] {
  const trimmed = pk?.trim();
  if (!trimmed) return [];

  const match = /^pk_(?:live|test)_([A-Za-z0-9+/=_-]+)$/.exec(trimmed);
  if (!match) return [];

  let decoded = '';
  try {
    const normalized = match[1].replaceAll('-', '+').replaceAll('_', '/');
    decoded = Buffer.from(normalized, 'base64').toString('utf8').trim();
  } catch {
    return [];
  }

  const host = decoded.replace(/\$+$/, '').trim().toLowerCase();
  if (!HOSTNAME_RE.test(host)) return [];

  const origins = [`https://${host}`];
  if (host.startsWith('clerk.')) {
    const root = host.slice('clerk.'.length);
    if (HOSTNAME_RE.test(root)) {
      origins.push(`https://accounts.${root}`);
    }
  }
  return origins;
}

export function getClerkCspOrigins(pk?: string): string[] {
  return Array.from(new Set([...BASE_CLERK_CSP_ORIGINS, ...getClerkCspOriginsFromKey(pk)]));
}
