import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

function normalizeHost(rawHost: string): string {
  const lower = rawHost.toLowerCase();
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) {
    return false;
  }
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  return false;
}

/**
 * Checks whether an IPv4 or IPv6 address belongs to loopback, private, link-local,
 * or metadata ranges.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = normalizeHost(rawIp).split('%')[0] ?? '';
  const family = net.isIP(ip);
  if (family === 4) {
    return isBlockedIpv4(ip);
  }
  if (family !== 6) {
    return false;
  }

  if (ip === '::' || ip === '::1') {
    return true;
  }

  // Handle IPv4-mapped IPv6 addresses: ::ffff:a.b.c.d or ::ffff:xxxx:yyyy
  if (ip.startsWith('::ffff:')) {
    const suffix = ip.slice('::ffff:'.length);
    if (net.isIP(suffix) === 4) {
      return isBlockedIpv4(suffix);
    }
    const hexParts = suffix.split(':');
    if (hexParts.length === 2 && hexParts[0] && hexParts[1]) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const mappedV4 = `${String((hi >> 8) & 0xff)}.${String(hi & 0xff)}.${String((lo >> 8) & 0xff)}.${String(lo & 0xff)}`;
        return isBlockedIpv4(mappedV4);
      }
    }
  }

  const firstHextetStr = ip.split(':')[0] || '0';
  const firstHextet = Number.parseInt(firstHextetStr, 16);
  if (Number.isFinite(firstHextet)) {
    // fc00::/7 unique local addresses (fc00..fdff)
    if ((firstHextet & 0xfe00) === 0xfc00) {
      return true;
    }
    // fe80::/10 link-local addresses (fe80..febf)
    if ((firstHextet & 0xffc0) === 0xfe80) {
      return true;
    }
  }

  return false;
}

/**
 * Validates that an outbound URL uses HTTPS, targets an allowlisted hostname,
 * and does not reference loopback, private, or cloud-metadata IP ranges.
 */
export function assertSafeOutboundUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid outbound URL.');
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`Blocked non-HTTPS outbound protocol: ${parsed.protocol}`);
  }

  const hostname = normalizeHost(parsed.hostname);
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new SsrfBlockedError(`Blocked loopback hostname: ${hostname}`);
  }

  if (isBlockedIpAddress(hostname)) {
    throw new SsrfBlockedError(`Blocked private/loopback/metadata IP: ${hostname}`);
  }

  const normalizedAllowed = new Set([...allowedHosts].map((h) => normalizeHost(h)));
  if (!normalizedAllowed.has(hostname)) {
    throw new SsrfBlockedError(`Blocked non-allowlisted outbound host: ${hostname}`);
  }

  return parsed;
}

export interface SafeFetchOptions extends RequestInit {
  readonly lookupFn?: (
    hostname: string,
    opts: { all: true },
  ) => Promise<ReadonlyArray<{ address: string; family: number }>>;
  readonly fetchFn?: typeof fetch;
}

/**
 * Performs an outbound HTTPS fetch after validating URL allowlist, resolved DNS IPs,
 * and disabling HTTP redirects (blocking 3xx responses to prevent redirect SSRF).
 */
export async function safeFetchWithNoRedirects(
  rawUrl: string,
  allowedHosts: ReadonlySet<string>,
  options: SafeFetchOptions = {},
): Promise<Response> {
  const url = assertSafeOutboundUrl(rawUrl, allowedHosts);
  const hostname = normalizeHost(url.hostname);

  if (net.isIP(hostname) === 0) {
    const resolver =
      options.lookupFn ?? ((host: string, opts: { all: true }) => dnsLookup(host, opts));
    const records = await resolver(hostname, { all: true });
    if (records.length === 0) {
      throw new SsrfBlockedError(`DNS resolution returned no addresses for ${hostname}`);
    }
    for (const record of records) {
      if (isBlockedIpAddress(record.address)) {
        throw new SsrfBlockedError(
          `Blocked resolved private/loopback/metadata IP ${record.address} for ${hostname}`,
        );
      }
    }
  }

  const { lookupFn: _lookupFn, fetchFn, ...fetchInit } = options;
  const doFetch = fetchFn ?? fetch;
  const response = await doFetch(url.toString(), {
    ...fetchInit,
    redirect: 'manual',
  });

  if (response.status >= 300 && response.status < 400) {
    throw new SsrfBlockedError(
      `Blocked HTTP redirect (${String(response.status)}) on outbound request.`,
    );
  }

  return response;
}
