import dns from 'node:dns/promises';
import net from 'node:net';
import { SsrfBlockedError } from './errors.js';

export const DNS_LOOKUP_TIMEOUT_MS = 4_000;
export const DEFAULT_ALLOWED_PORTS = new Set([80, 443]);

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
  'instance-data',
]);

const BLOCKED_SUFFIX_HOSTNAMES = [
  '.localhost',
  '.local',
  '.internal',
  '.home.arpa',
  '.localdomain',
];

/**
 * Wrap a promise with a strict timeout and optional AbortSignal, always cleaning up listeners/timers.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
function withTimeout(promise, timeoutMs, label, signal) {
  if (signal?.aborted) {
    const err = new Error(`${label} aborted before completion`);
    err.code = 'ABORTED';
    return Promise.reject(err);
  }

  let timer;
  let onAbort;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      reject(err);
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        const err = new Error(`${label} aborted`);
        err.code = 'ABORTED';
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  });
}

/**
 * Parse a strict dotted-quad IPv4 address into 4 octets, or null if invalid.
 * @param {string} ip
 * @returns {number[] | null}
 */
export function parseStrictIpv4(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

/**
 * Return true if an IPv4 octet tuple falls in any non-global-unicast range.
 * @param {number[]} o
 * @returns {boolean}
 */
function isDisallowedIpv4Octets(o) {
  const [a, b, c] = o;
  if (a === 0) return true; // 0.0.0.0/8 ("this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (6to4 relay)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/**
 * Expand an IPv6 string (without brackets or zone id) into 8 16-bit integer groups.
 * @param {string} rawIp
 * @returns {number[] | null}
 */
export function parseIpv6Groups(rawIp) {
  if (typeof rawIp !== 'string' || !rawIp || rawIp.includes('%')) return null;
  let ip = rawIp.toLowerCase();

  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseStrictIpv4(ip.slice(lastColon + 1));
    if (!v4) return null;
    const g1 = ((v4[0] << 8) | v4[1]).toString(16);
    const g2 = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${g1}:${g2}`;
  }

  const dblParts = ip.split('::');
  if (dblParts.length > 2) return null;

  const parsePart = (part) => {
    if (!part) return [];
    const tokens = part.split(':');
    const out = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (dblParts.length === 2) {
    const left = parsePart(dblParts[0]);
    const right = parsePart(dblParts[1]);
    if (!left || !right) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...new Array(missing).fill(0), ...right];
  }

  const full = parsePart(dblParts[0]);
  if (!full || full.length !== 8) return null;
  return full;
}

/**
 * Return true if an IPv4 or IPv6 address is non-public or unparseable (fail-closed).
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isDisallowedIp(rawIp) {
  if (typeof rawIp !== 'string') return true;
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  if (!ip) return true;
  if (ip.includes('%')) return true;

  if (!ip.includes(':')) {
    const octets = parseStrictIpv4(ip);
    if (!octets) return true;
    return isDisallowedIpv4Octets(octets);
  }

  const g = parseIpv6Groups(ip);
  if (!g) return true;

  // ::/96 (unspecified, loopback, IPv4-compatible)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const embedded = [(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff];
    // Fail-closed: check embedded IPv4 (and disallow any non-public mapped address)
    return isDisallowedIpv4Octets(embedded);
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
  // 64:ff9b::/32 (covers both 64:ff9b::/96 well-known and 64:ff9b:1::/48 local-use NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;
  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
  // 2001::/32 (Teredo) and 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) return true;
  // fc00::/7 (ULA)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // fec0::/10 (site-local deprecated)
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Detect ambiguous/obfuscated numeric IPv4 hostnames (decimal, hex, octal, short forms).
 * @param {string} hostname
 * @returns {boolean}
 */
export function isAmbiguousNumericHost(hostname) {
  const h = hostname.toLowerCase();
  if (/^0x[0-9a-f]+$/.test(h)) return true;
  if (/^\d+$/.test(h)) return true;
  const parts = h.split('.');
  if (parts.length >= 2 && parts.length <= 4) {
    const allNumeric = parts.every((p) => /^(?:\d+|0x[0-9a-f]+)$/i.test(p));
    if (allNumeric) {
      if (parts.length < 4) return true;
      if (parts.some((p) => p.startsWith('0x') || (p.length > 1 && p.startsWith('0')))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validate hostname lexical safety before DNS resolution.
 * @param {string} rawHostname
 * @returns {string}
 */
export function assertSafeHostname(rawHostname) {
  const hostname = String(rawHostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!hostname) {
    throw new SsrfBlockedError('Blocked empty hostname.');
  }
  if (BLOCKED_EXACT_HOSTNAMES.has(hostname)) {
    throw new SsrfBlockedError(`Blocked restricted hostname: ${hostname}`, { hostname });
  }
  for (const suffix of BLOCKED_SUFFIX_HOSTNAMES) {
    if (hostname.endsWith(suffix)) {
      throw new SsrfBlockedError(`Blocked restricted hostname suffix: ${hostname}`, { hostname });
    }
  }
  if (isAmbiguousNumericHost(hostname)) {
    throw new SsrfBlockedError(`Blocked ambiguous numeric IP hostname: ${hostname}`, { hostname });
  }
  return hostname;
}

/**
 * Default DNS lookup wrapper returning all A/AAAA addresses.
 * @param {string} hostname
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
export async function defaultDnsLookup(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return Array.isArray(records) ? records : [records];
}

/**
 * Fully validate a target URL against SSRF rules (scheme, credentials, port, hostname,
 * DNS-first resolution with 4s timeout, global-unicast IP check on ALL returned addresses).
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [options.dnsLookup]
 * @param {number} [options.dnsTimeoutMs]
 * @param {Set<number>} [options.allowedPorts]
 * @param {AbortSignal} [options.signal]
 */
export async function validateAndResolveUrl(rawUrl, options = {}) {
  const dnsLookup = options.dnsLookup || defaultDnsLookup;
  const dnsTimeoutMs = Math.max(250, Number(options.dnsTimeoutMs) || DNS_LOOKUP_TIMEOUT_MS);
  const allowedPorts = options.allowedPorts || DEFAULT_ALLOWED_PORTS;

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError(`Invalid URL: ${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SsrfBlockedError(`Blocked URL protocol: ${url.protocol}`, { protocol: url.protocol });
  }

  if (url.username || url.password) {
    throw new SsrfBlockedError('Blocked URL containing embedded credentials.');
  }

  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!Number.isInteger(port) || !allowedPorts.has(port)) {
    throw new SsrfBlockedError(
      `Blocked outbound TCP port: ${port}. Only ports ${[...allowedPorts].join(', ')} are allowed.`,
      { port },
    );
  }

  const hostname = assertSafeHostname(url.hostname);
  const ipFamily = net.isIP(hostname);
  let addresses;

  if (ipFamily === 4 || ipFamily === 6) {
    if (isDisallowedIp(hostname)) {
      throw new SsrfBlockedError(`Blocked non-public IP address: ${hostname}`, { ip: hostname });
    }
    addresses = [{ address: hostname, family: ipFamily }];
  } else {
    let resolved;
    try {
      resolved = await withTimeout(
        dnsLookup(hostname),
        dnsTimeoutMs,
        `DNS lookup for ${hostname}`,
        options.signal,
      );
    } catch (err) {
      throw new SsrfBlockedError(`DNS resolution failed for ${hostname}: ${err?.message || err}`, {
        hostname,
        reason: err?.code === 'ETIMEDOUT' ? 'dns_timeout' : err?.code === 'ABORTED' ? 'aborted' : 'dns_failure',
      });
    }

    if (!Array.isArray(resolved) || resolved.length === 0) {
      throw new SsrfBlockedError(`DNS resolution returned no addresses for ${hostname}`, { hostname });
    }

    for (const rec of resolved) {
      const addr = rec?.address;
      if (!addr || isDisallowedIp(addr)) {
        throw new SsrfBlockedError(
          `Blocked hostname ${hostname}: resolved to disallowed IP ${addr}`,
          { hostname, ip: addr },
        );
      }
    }

    addresses = resolved.map((rec) => ({
      address: rec.address,
      family: rec.family || net.isIP(rec.address) || 4,
    }));
  }

  addresses.sort((a, b) => a.family - b.family);
  const pinned = addresses[0];

  return {
    url,
    hostname,
    protocol: /** @type {'http:' | 'https:'} */ (url.protocol),
    port,
    pinnedAddress: pinned.address,
    pinnedFamily: pinned.family,
    addresses,
  };
}
