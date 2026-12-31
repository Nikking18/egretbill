const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const PROD_CLERK_CSP_ORIGINS = [
  'https://clerk.egretbill.com',
  'https://accounts.egretbill.com',
] as const;

const DEV_CLERK_CSP_ORIGINS = ['https://*.clerk.accounts.dev'] as const;

const DEV_CLERK_ORIGIN_RE = /^https:\/\/(?:[a-z0-9-]+\.)*accounts\.dev$/i;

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
  if (
    host.startsWith('clerk.') &&
    host !== 'clerk.accounts.dev' &&
    !host.endsWith('.clerk.accounts.dev')
  ) {
    const root = host.slice('clerk.'.length);
    if (HOSTNAME_RE.test(root) && root !== 'accounts.dev') {
      origins.push(`https://accounts.${root}`);
    }
  }
  return origins;
}

export function getClerkCspOrigins(
  pk?: string,
  options?: { includeDevOrigins?: boolean }
): string[] {
  const includeDevOrigins = options?.includeDevOrigins ?? true;
  const keyOrigins = includeDevOrigins
    ? getClerkCspOriginsFromKey(pk)
    : getClerkCspOriginsFromKey(pk).filter((o) => !DEV_CLERK_ORIGIN_RE.test(o));

  return Array.from(
    new Set([
      ...(includeDevOrigins ? DEV_CLERK_CSP_ORIGINS : []),
      ...PROD_CLERK_CSP_ORIGINS,
      ...keyOrigins,
    ])
  );
}
