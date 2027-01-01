const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

const DNS_REBINDING_WILDCARD_DOMAINS = [
  'nip.io',
  'sslip.io',
  'xip.io',
  'localtest.me',
  'lvh.me',
] as const;

export function isPrivateOrReservedIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => o < 0 || o > 255)) return false;
  const [a, b, c] = octets;

  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // IETF Protocol Assignments 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 192.0.2.0/24
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 203.0.113.0/24
  if (a >= 224) return true; // Multicast (224.0.0.0/4), Reserved (240.0.0.0/4), Broadcast

  return false;
}

function expandIpv6Hextets(addr: string): number[] | null {
  let raw = addr.toLowerCase();
  const zoneIdx = raw.indexOf('%');
  if (zoneIdx !== -1) raw = raw.slice(0, zoneIdx);
  if (!raw) return null;

  const v4Tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(raw);
  if (v4Tail) {
    const octets = v4Tail[1].split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => o < 0 || o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    raw = raw.slice(0, -v4Tail[1].length) + `${hi}:${lo}`;
  }

  const halves = raw.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;

  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const groups = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill('0'),
    ...tail,
  ];
  if (groups.length !== 8) return null;

  const hextets: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    hextets.push(Number.parseInt(g, 16));
  }
  return hextets;
}

function isPrivateOrReservedIpv6(addr: string): boolean {
  const h = expandIpv6Hextets(addr);
  if (!h) return true; // Fail closed on malformed IPv6 literals

  // ::/96 (includes :: unspecified, ::1 loopback, and deprecated IPv4-compatible ::w.x.y.z)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return true;
  }
  // ::ffff:0:0:0/96 (IPv4-translated SIIT)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return true;
  }
  // 64:ff9b::/96 (NAT64 well-known)
  if (
    h[0] === 0x0064 &&
    h[1] === 0xff9b &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0
  ) {
    return true;
  }
  // 64:ff9b:1::/48 (NAT64 local-use)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
    return true;
  }
  // 100::/64 (Discard-only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
    return true;
  }
  // 2001::/32 (Teredo)
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    return true;
  }
  // 2001:db8::/32 (Documentation)
  if (h[0] === 0x2001 && h[1] === 0x0db8) {
    return true;
  }
  // 2002::/16 (6to4)
  if (h[0] === 0x2002) {
    return true;
  }
  // fc00::/7 (Unique Local Addresses)
  if ((h[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 (Link-Local)
  if ((h[0] & 0xffc0) === 0xfe80) {
    return true;
  }
  // fec0::/10 (Deprecated Site-Local)
  if ((h[0] & 0xffc0) === 0xfec0) {
    return true;
  }
  // ff00::/8 (Multicast)
  if ((h[0] & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

export function isPrivateOrReservedHostname(hostname: string): boolean {
  const bare = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!bare) return true;

  if (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare.endsWith('.local') ||
    bare.endsWith('.internal')
  ) {
    return true;
  }

  if (
    DNS_REBINDING_WILDCARD_DOMAINS.some(
      (domain) => bare === domain || bare.endsWith(`.${domain}`)
    )
  ) {
    return true;
  }

  if (isPrivateOrReservedIpv4(bare)) return true;

  if (bare.includes(':')) {
    return isPrivateOrReservedIpv6(bare);
  }

  // Catch decimal/hex/octal IPv4 forms if passed directly without URL normalization
  try {
    const normalized = new URL(`http://${bare}`).hostname;
    if (normalized !== bare && isPrivateOrReservedIpv4(normalized)) {
      return true;
    }
  } catch {
    return true;
  }

  return false;
}

export function sanitizeSafeUrl(
  raw: string | null | undefined,
  allowedProtocols: readonly string[] = ['https:', 'http:'],
  opts?: { rejectPrivateHosts?: boolean }
): string | null {
  if (raw === undefined || raw === null) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (CONTROL_CHARS_RE.test(trimmed)) return null;

  let candidate = trimmed;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate);
  if (!hasScheme) {
    if (
      allowedProtocols.includes('https:') &&
      !candidate.startsWith('//') &&
      !candidate.startsWith('\\') &&
      candidate.includes('.')
    ) {
      candidate = `https://${candidate}`;
    } else {
      return null;
    }
  }

  try {
    const parsed = new URL(candidate);
    if (!allowedProtocols.includes(parsed.protocol)) {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (parsed.protocol === 'upi:') {
      if (parsed.hostname.toLowerCase() !== 'pay') {
        return null;
      }
    }
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      if (!parsed.hostname) {
        return null;
      }
      if (opts?.rejectPrivateHosts && isPrivateOrReservedHostname(parsed.hostname)) {
        return null;
      }
    }
    return parsed.toString();
  } catch {
    return null;
  }
}
