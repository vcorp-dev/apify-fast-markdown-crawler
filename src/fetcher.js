import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { FetchError, PayloadTooLargeError, SsrfBlockedError } from './errors.js';
import { validateAndResolveUrl } from './ssrf.js';

export const MIN_TIMEOUT_MS = 1_000;
export const DEFAULT_TIMEOUT_MS = 8_000;
export const MAX_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB strict cap
export const MAX_REDIRECT_HOPS = 3;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const ALLOWED_CONTENT_TYPE_REGEX =
  /^(?:text\/html|application\/xhtml\+xml|text\/plain|text\/markdown|text\/x-markdown|text\/xml|application\/xml|application\/rss\+xml|application\/atom\+xml)\s*(?:;|$)/i;

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (compatible; VCorpFastMarkdownCrawler/1.0; +https://vcorp-dev.github.io)';

/**
 * Create a pinned DNS lookup callback compatible with both single-address
 * and `{ all: true }` invocations in Node.js 22.
 * @param {string} address
 * @param {number} family
 */
export function createPinnedLookup(address, family) {
  return function pinnedLookup(_hostname, opts, cb) {
    const callback = typeof opts === 'function' ? opts : cb;
    if (opts && typeof opts === 'object' && opts.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

/**
 * Format HTTP Host header safely (brackets IPv6 literals per RFC 3986).
 * @param {string} hostname
 * @param {number} port
 * @param {boolean} isHttps
 */
export function formatHostHeader(hostname, port, isHttps) {
  const formattedHost = net.isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const defaultPort = isHttps ? 443 : 80;
  return port === defaultPort ? formattedHost : `${formattedHost}:${port}`;
}

/**
 * Decode compressed HTTP body buffer with a strict decompressed byte cap.
 * @param {Buffer} rawBuffer
 * @param {string} encoding
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
export function decompressWithCap(rawBuffer, encoding, maxBytes) {
  const enc = String(encoding || '').trim().toLowerCase();
  if (!enc || enc === 'identity') {
    if (rawBuffer.length > maxBytes) {
      return Promise.reject(new PayloadTooLargeError(`Response exceeded ${maxBytes} byte cap.`));
    }
    return Promise.resolve(rawBuffer);
  }

  let inflater;
  if (enc === 'gzip' || enc === 'x-gzip') {
    inflater = zlib.createGunzip({ maxOutputLength: maxBytes });
  } else if (enc === 'deflate') {
    inflater = zlib.createInflate({ maxOutputLength: maxBytes });
  } else if (enc === 'br') {
    inflater = zlib.createBrotliDecompress({ maxOutputLength: maxBytes });
  } else {
    return Promise.reject(new FetchError(`Unsupported Content-Encoding: ${enc}`, 502));
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      reject(err);
    };

    inflater.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
        return;
      }
      chunks.push(chunk);
    });

    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });

    inflater.on('error', (err) => {
      if (err?.code === 'ERR_BUFFER_TOO_LARGE') {
        fail(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
        return;
      }
      if (enc === 'deflate' && !settled) {
        settled = true;
        zlib.inflateRaw(rawBuffer, { maxOutputLength: maxBytes }, (rawErr, out) => {
          if (rawErr) {
            if (rawErr.code === 'ERR_BUFFER_TOO_LARGE') {
              reject(new PayloadTooLargeError(`Decompressed response exceeded ${maxBytes} byte cap.`));
            } else {
              reject(new FetchError(`Failed to decompress response: ${rawErr.message}`, 502));
            }
            return;
          }
          resolve(out);
        });
        return;
      }
      fail(new FetchError(`Failed to decompress response (${enc}): ${err.message}`, 502));
    });

    inflater.end(rawBuffer);
  });
}

/**
 * Perform a single SSRF-pinned HTTP(S) GET request (no automatic redirects).
 * Immediately calls `res.destroy(); req.destroy();` on redirects, oversized
 * Content-Length, and disallowed non-HTML/non-text/non-XML Content-Type.
 *
 * @param {Awaited<ReturnType<typeof validateAndResolveUrl>>} target
 * @param {object} opts
 * @param {AbortSignal} opts.signal
 * @param {number} opts.maxBytes
 * @param {string} opts.userAgent
 * @param {string} [opts.accept]
 * @param {'GET' | 'HEAD'} [opts.method='GET']
 */
function performPinnedRequest(target, { signal, maxBytes, userAgent, accept, method = 'GET' }) {
  const isHttps = target.protocol === 'https:';
  const transport = isHttps ? https : http;
  const hostHeader = formatHostHeader(target.hostname, target.port, isHttps);
  const isIpLiteral = net.isIP(target.hostname) !== 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port,
        path: `${target.url.pathname}${target.url.search}`,
        method,
        agent: false,
        autoSelectFamily: false,
        lookup: createPinnedLookup(target.pinnedAddress, target.pinnedFamily),
        servername: isHttps && !isIpLiteral ? target.hostname : undefined,
        signal,
        headers: {
          Host: hostHeader,
          'User-Agent': userAgent,
          Accept:
            accept ||
            'text/html,application/xhtml+xml,text/markdown,text/plain;q=0.9,application/xml;q=0.8,*/*;q=0.5',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Encoding': 'gzip, deflate, br',
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        const headers = res.headers || {};
        const contentType = String(headers['content-type'] || '').trim();
        const contentEncoding = String(headers['content-encoding'] || '').trim();

        // Immediately destroy socket on redirects
        if (REDIRECT_STATUSES.has(statusCode)) {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({
              statusCode,
              headers,
              body: Buffer.alloc(0),
              contentType,
              contentEncoding,
              skippedContentType: false,
            });
          }
          return;
        }

        // Reject oversized Content-Length before streaming (skip on HEAD probes so large llms-full.txt still report found)
        const rawLength = headers['content-length'];
        if (method !== 'HEAD' && rawLength !== undefined) {
          const declaredLen = Number(Array.isArray(rawLength) ? rawLength[0] : rawLength);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            res.destroy();
            req.destroy();
            finishErr(
              new PayloadTooLargeError(`Declared Content-Length ${declaredLen} exceeds ${maxBytes} byte cap.`),
            );
            return;
          }
        }

        // Reject missing or disallowed non-HTML/non-text/non-XML Content-Type immediately
        if (!contentType || !ALLOWED_CONTENT_TYPE_REGEX.test(contentType)) {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({
              statusCode,
              headers,
              body: Buffer.alloc(0),
              contentType,
              contentEncoding,
              skippedContentType: true,
            });
          }
          return;
        }

        // HEAD requests do not carry a body — close immediately after headers
        if (method === 'HEAD') {
          res.destroy();
          req.destroy();
          if (!settled) {
            settled = true;
            resolve({
              statusCode,
              headers,
              body: Buffer.alloc(0),
              contentType,
              contentEncoding,
              skippedContentType: false,
            });
          }
          return;
        }

        const chunks = [];
        let totalBytes = 0;

        res.on('data', (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            finishErr(new PayloadTooLargeError(`Response body exceeded ${maxBytes} byte cap.`));
            return;
          }
          chunks.push(chunk);
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers,
            body: Buffer.concat(chunks, totalBytes),
            contentType,
            contentEncoding,
            skippedContentType: false,
          });
        });

        res.on('error', (err) => {
          if (err?.name === 'AbortError' || signal?.aborted) {
            finishErr(
              new FetchError(`Request aborted or timed out for ${target.url.toString()}`, 504, {
                errorCode: 'ETIMEDOUT',
              }),
            );
            return;
          }
          finishErr(new FetchError(`Response stream failed: ${err.message}`, 502, { errorCode: err?.code }));
        });
      },
    );

    req.on('error', (err) => {
      if (err?.name === 'AbortError' || signal?.aborted) {
        finishErr(
          new FetchError(`Request aborted or timed out for ${target.url.toString()}`, 504, {
            errorCode: 'ETIMEDOUT',
          }),
        );
        return;
      }
      finishErr(
        new FetchError(`HTTP request failed for ${target.hostname}: ${err.message}`, 502, {
          errorCode: err?.code,
        }),
      );
    });

    req.end();
  });
}

/**
 * SSRF-hardened HTTP(S) fetcher with DNS-first validation, pinned socket lookup,
 * manual per-hop redirect validation (max 3), 2 MB streaming/decompressed cap,
 * 4s DNS timeout, and 8s fetch timeout.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.maxBytes]
 * @param {number} [options.maxRedirects]
 * @param {string} [options.userAgent]
 * @param {string} [options.accept]
 * @param {'GET' | 'HEAD'} [options.method='GET']
 * @param {AbortSignal} [options.signal]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [options.dnsLookup]
 * @param {number} [options.dnsTimeoutMs]
 * @param {Set<number>} [options.allowedPorts]
 * @param {typeof performPinnedRequest} [options.requestImpl]
 */
export async function safeFetchText(rawUrl, options = {}) {
  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(MIN_TIMEOUT_MS, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS),
  );
  const maxBytes = Math.min(
    MAX_RESPONSE_BYTES,
    Math.max(1024, Number(options.maxBytes) || MAX_RESPONSE_BYTES),
  );
  const maxRedirects = Math.min(
    MAX_REDIRECT_HOPS,
    Math.max(0, options.maxRedirects ?? MAX_REDIRECT_HOPS),
  );
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;
  const requestImpl = options.requestImpl || performPinnedRequest;

  const controller = new AbortController();
  const externalSignal = options.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new FetchError(`Request aborted before start for ${rawUrl}`, 499, { errorCode: 'ABORTED' });
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const redirectChain = [];
  let currentUrl = rawUrl;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (controller.signal.aborted) {
        throw new FetchError(`Request aborted or timed out for ${currentUrl}`, 504, {
          errorCode: 'ETIMEDOUT',
        });
      }

      const resolved = await validateAndResolveUrl(currentUrl, {
        dnsLookup: options.dnsLookup,
        dnsTimeoutMs: options.dnsTimeoutMs,
        allowedPorts: options.allowedPorts,
        signal: controller.signal,
      });

      const res = await requestImpl(resolved, {
        signal: controller.signal,
        maxBytes,
        userAgent,
        accept: options.accept,
        method: options.method || 'GET',
      });

      if (REDIRECT_STATUSES.has(res.statusCode)) {
        const rawLoc = res.headers?.location;
        const location = Array.isArray(rawLoc) ? rawLoc[0] : rawLoc;
        if (!location || typeof location !== 'string') {
          throw new FetchError(`Redirect HTTP ${res.statusCode} missing Location header.`, 502);
        }
        if (hop >= maxRedirects) {
          throw new FetchError(`Exceeded maximum redirect hops (${maxRedirects}).`, 502, {
            redirectChain,
          });
        }
        let nextUrl;
        try {
          nextUrl = new URL(location, resolved.url.toString()).toString();
        } catch {
          throw new SsrfBlockedError(`Blocked invalid redirect Location: ${location}`);
        }
        redirectChain.push(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      const decoded =
        options.method === 'HEAD' || res.body.length === 0
          ? res.body
          : await decompressWithCap(res.body, res.contentEncoding, maxBytes);
      const body = decoded.toString('utf8');

      return {
        url: rawUrl,
        finalUrl: resolved.url.toString(),
        statusCode: res.statusCode,
        headers: res.headers,
        contentType: res.contentType,
        skippedContentType: Boolean(res.skippedContentType),
        body,
        byteLength: decoded.length,
        redirectChain,
        pinnedIp: resolved.pinnedAddress,
      };
    }

    throw new FetchError(`Exceeded maximum redirect hops (${maxRedirects}).`, 502);
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
