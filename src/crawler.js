import { safeFetchText, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS } from './fetcher.js';
import { htmlToMarkdown, countWords, sha256Hex, buildFrontmatter } from './html-to-markdown.js';
import { chunkMarkdownForRag, normalizeChunkOptions } from './chunker.js';
import {
  normalizeUrl,
  dedupUrlKey,
  normalizeStartUrls,
  getOrigin,
  matchesUrlFilters,
  parseSitemapXml,
  parseLlmsTxt,
  isSkippableAssetUrl,
} from './discovery.js';
import { SsrfBlockedError, ValidationError } from './errors.js';

export const DEFAULT_MAX_PAGES = 50;
export const MAX_ALLOWED_PAGES = 5_000;
export const DEFAULT_MAX_DEPTH = 2;
export const MAX_ALLOWED_DEPTH = 10;
export const DEFAULT_CONCURRENCY = 5;
export const MAX_ALLOWED_CONCURRENCY = 8;
export const MAX_CHILD_SITEMAPS = 5;
export const MAX_STATE_ENTRIES = 50_000;
export const MAX_DISCOVERY_ORIGINS = 10;

export function clampMaxPages(val, cap = MAX_ALLOWED_PAGES) {
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.min(DEFAULT_MAX_PAGES, cap);
  return Math.min(cap, Math.max(1, Math.floor(n)));
}

export function clampMaxDepth(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_MAX_DEPTH;
  return Math.min(MAX_ALLOWED_DEPTH, Math.max(0, Math.floor(n)));
}

export function clampConcurrency(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_ALLOWED_CONCURRENCY, Math.max(1, Math.floor(n)));
}

export function clampTimeoutMs(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(n)));
}

function isPlainOrMarkdownContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return ct.startsWith('text/plain') || ct.startsWith('text/markdown') || ct.startsWith('text/x-markdown');
}

function isXmlContentType(contentType) {
  const ct = String(contentType || '').toLowerCase();
  return ct.includes('xml');
}

function computeDiffStatus(contentHash, urlKey, previousHashes) {
  if (!previousHashes || typeof previousHashes !== 'object' || !contentHash) {
    return 'new';
  }
  if (!Object.hasOwn(previousHashes, urlKey)) return 'new';
  const prev = previousHashes[urlKey];
  if (typeof prev !== 'string' || !prev) return 'new';
  return prev === contentHash ? 'unchanged' : 'updated';
}

async function withConcurrencySlot(options, fn) {
  let acquired = false;
  try {
    if (typeof options.acquireSlot === 'function') {
      await options.acquireSlot();
      acquired = true;
    }
    return await fn();
  } finally {
    if (acquired && typeof options.releaseSlot === 'function') {
      options.releaseSlot();
    }
  }
}

function resolveIncludeRagChunks(options) {
  if (options.includeRagChunks === true) return true;
  if (options.ragChunks === true) return true;
  if (options.ragChunks && typeof options.ragChunks === 'object') return true;
  return false;
}

function resolveChunkConfig(options) {
  if (options.ragChunks && typeof options.ragChunks === 'object') {
    return normalizeChunkOptions(options.ragChunks);
  }
  return normalizeChunkOptions({
    chunkChars: options.chunkChars,
    overlapChars: options.overlapChars,
  });
}

/**
 * Fetch `/llms.txt` and probe `/llms-full.txt` for a site origin.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {typeof safeFetchText} [options.fetchFn]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [options.dnsLookup]
 * @param {Set<number>} [options.allowedPorts]
 * @param {boolean} [options.includeFullText=false]
 * @param {() => Promise<void> | void} [options.acquireSlot]
 * @param {() => void} [options.releaseSlot]
 */
export async function fetchLlmsTxtForSite(rawUrl, options = {}) {
  const norm = normalizeUrl(rawUrl);
  if (!norm) {
    throw new ValidationError(`Invalid URL: ${rawUrl}`);
  }
  const origin = getOrigin(norm);
  if (!origin) {
    throw new ValidationError(`Unable to determine origin for URL: ${rawUrl}`);
  }

  const fetchFn = options.fetchFn || safeFetchText;
  const baseFetchOpts = {
    timeoutMs: clampTimeoutMs(options.timeoutMs),
    signal: options.signal,
    dnsLookup: options.dnsLookup,
    allowedPorts: options.allowedPorts,
    accept: 'text/markdown,text/plain;q=0.9,*/*;q=0.5',
  };

  const llmsUrl = `${origin}/llms.txt`;
  const llmsFullUrl = `${origin}/llms-full.txt`;

  // Always route discovery fetches through the global concurrency semaphore.
  // When includeFullText is false, probe /llms-full.txt with HEAD so we never download
  // a 2 MB body just to discard it!
  const includeFullText = options.includeFullText === true;
  const [llmsRes, llmsFullRes] = await Promise.allSettled([
    withConcurrencySlot(options, () => fetchFn(llmsUrl, { ...baseFetchOpts, method: 'GET' })),
    withConcurrencySlot(options, () =>
      fetchFn(llmsFullUrl, { ...baseFetchOpts, method: includeFullText ? 'GET' : 'HEAD' }),
    ),
  ]);

  const result = {
    origin,
    llmsTxt: {
      url: llmsUrl,
      found: false,
      statusCode: null,
      byteLength: 0,
      links: [],
      urls: [],
      content: null,
      error: null,
    },
    llmsFullTxt: {
      url: llmsFullUrl,
      found: false,
      statusCode: null,
      byteLength: 0,
      wordCount: 0,
      tokenEstimate: 0,
      contentHash: null,
      content: null,
      error: null,
    },
  };

  if (llmsRes.status === 'fulfilled') {
    const r = llmsRes.value;
    result.llmsTxt.statusCode = r.statusCode;
    if (r.statusCode >= 200 && r.statusCode < 300 && !r.skippedContentType && r.body.trim()) {
      const trimmed = r.body.trimStart().toLowerCase();
      const looksLikeHtml = trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
      if (!looksLikeHtml) {
        const parsed = parseLlmsTxt(r.body, origin);
        result.llmsTxt.found = true;
        result.llmsTxt.byteLength = r.byteLength;
        result.llmsTxt.links = parsed.links;
        result.llmsTxt.urls = parsed.urls;
        result.llmsTxt.content = includeFullText ? r.body : r.body.slice(0, 16_384);
      }
    }
  } else {
    result.llmsTxt.error = llmsRes.reason?.message || String(llmsRes.reason);
  }

  if (llmsFullRes.status === 'fulfilled') {
    const r = llmsFullRes.value;
    result.llmsFullTxt.statusCode = r.statusCode;
    if (r.statusCode >= 200 && r.statusCode < 300 && !r.skippedContentType) {
      if (includeFullText) {
        if (r.body.trim()) {
          const trimmed = r.body.trimStart().toLowerCase();
          const looksLikeHtml = trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html');
          if (!looksLikeHtml) {
            result.llmsFullTxt.found = true;
            result.llmsFullTxt.byteLength = r.byteLength;
            result.llmsFullTxt.wordCount = countWords(r.body);
            result.llmsFullTxt.tokenEstimate = Math.ceil(r.body.length / 4);
            result.llmsFullTxt.contentHash = sha256Hex(r.body);
            result.llmsFullTxt.content = r.body;
          }
        }
      } else {
        // Lightweight HEAD probe: avoid HTML 404 fallback masquerading as markdown
        const ct = String(r.contentType || '').toLowerCase();
        const looksLikeHtml = ct.includes('text/html') || ct.includes('application/xhtml');
        if (!looksLikeHtml) {
          const rawLen = r.headers?.['content-length'];
          const declaredLen = rawLen !== undefined ? Number(Array.isArray(rawLen) ? rawLen[0] : rawLen) : 0;
          result.llmsFullTxt.found = true;
          result.llmsFullTxt.byteLength = Number.isFinite(declaredLen) && declaredLen > 0 ? declaredLen : 0;
          result.llmsFullTxt.tokenEstimate =
            result.llmsFullTxt.byteLength > 0 ? Math.ceil(result.llmsFullTxt.byteLength / 4) : 0;
        }
      }
    }
  } else {
    result.llmsFullTxt.error = llmsFullRes.reason?.message || String(llmsFullRes.reason);
  }

  return result;
}

/**
 * Discover URLs from `/sitemap.xml` (following up to MAX_CHILD_SITEMAPS child indexes).
 *
 * @param {string} origin
 * @param {object} opts
 * @returns {Promise<{ found: boolean, urls: string[], sitemapsChecked: number }>}
 */
async function discoverSitemapUrls(origin, opts) {
  const fetchFn = opts.fetchFn || safeFetchText;
  const maxPages = opts.maxPages || DEFAULT_MAX_PAGES;
  const maxUrls = Math.max(20, maxPages * 4);
  const maxChildSitemaps = Math.min(MAX_CHILD_SITEMAPS, Math.max(0, Math.floor(maxPages / 5)));
  const fetchOpts = {
    timeoutMs: opts.timeoutMs,
    signal: opts.signal,
    dnsLookup: opts.dnsLookup,
    allowedPorts: opts.allowedPorts,
    accept: 'application/xml,text/xml;q=0.9,text/plain;q=0.5',
  };

  const rootUrl = `${origin}/sitemap.xml`;
  const discovered = [];
  const seen = new Set();
  let found = false;
  let checked = 0;

  try {
    checked++;
    const rootRes = await withConcurrencySlot(opts, () => fetchFn(rootUrl, fetchOpts));
    if (rootRes.statusCode >= 200 && rootRes.statusCode < 300 && !rootRes.skippedContentType) {
      const lower = rootRes.body.trimStart().toLowerCase();
      if (isXmlContentType(rootRes.contentType) || lower.startsWith('<?xml') || lower.includes('<urlset') || lower.includes('<sitemapindex')) {
        found = true;
        const parsed = parseSitemapXml(rootRes.body, origin);
        for (const u of parsed.urls) {
          const dk = dedupUrlKey(u);
          if (dk && !seen.has(dk) && discovered.length < maxUrls) {
            seen.add(dk);
            discovered.push(u);
          }
        }
        if (parsed.isIndex && parsed.childSitemaps.length > 0 && maxChildSitemaps > 0 && discovered.length < maxUrls) {
          const children = parsed.childSitemaps.slice(0, maxChildSitemaps);
          for (const childUrl of children) {
            if (opts.signal?.aborted || discovered.length >= maxUrls) break;
            if (getOrigin(childUrl) !== origin) continue;
            try {
              checked++;
              const childRes = await withConcurrencySlot(opts, () => fetchFn(childUrl, fetchOpts));
              if (childRes.statusCode >= 200 && childRes.statusCode < 300 && !childRes.skippedContentType) {
                const childParsed = parseSitemapXml(childRes.body, origin);
                for (const u of childParsed.urls) {
                  const dk = dedupUrlKey(u);
                  if (dk && !seen.has(dk) && discovered.length < maxUrls) {
                    seen.add(dk);
                    discovered.push(u);
                  }
                }
              }
            } catch {
              // Ignore individual child sitemap errors cleanly
            }
          }
        }
      }
    }
  } catch {
    // Sitemap missing or blocked — non-fatal
  }

  return { found, urls: discovered, sitemapsChecked: checked };
}

/**
 * Crawl and convert a single URL to clean Markdown.
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string} [options.source='start_url']
 * @param {number} [options.depth=0]
 * @param {boolean} [options.includeFrontmatter=true]
 * @param {boolean} [options.includeRagChunks=false]
 * @param {number} [options.chunkChars]
 * @param {number} [options.overlapChars]
 * @param {Record<string, string>} [options.previousHashes]
 * @param {typeof safeFetchText} [options.fetchFn]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [options.dnsLookup]
 * @param {Set<number>} [options.allowedPorts]
 * @param {() => Promise<void> | void} [options.acquireSlot]
 * @param {() => void} [options.releaseSlot]
 */
export async function crawlSingleUrl(rawUrl, options = {}) {
  const startedAt = Date.now();
  const normalized = normalizeUrl(rawUrl);
  const source = options.source || 'start_url';
  const depth = options.depth ?? 0;
  const includeFrontmatter = options.includeFrontmatter !== false;
  const includeChunks = resolveIncludeRagChunks(options);
  const chunkConfig = includeChunks ? resolveChunkConfig(options) : null;
  const fetchFn = options.fetchFn || safeFetchText;

  if (!normalized) {
    return {
      record: {
        url: String(rawUrl || ''),
        finalUrl: null,
        source,
        depth,
        status: 'error',
        diffStatus: 'new',
        contentHash: null,
        httpStatus: null,
        contentType: null,
        error: `Invalid URL: ${rawUrl}`,
        metadata: {
          title: null,
          description: null,
          canonical: null,
          lang: null,
          author: null,
          publishedAt: null,
          wordCount: 0,
          tokenEstimate: 0,
        },
        frontmatter: null,
        markdown: '',
        linksDiscovered: 0,
        byteLength: 0,
        durationMs: Date.now() - startedAt,
        fetchedAt: new Date().toISOString(),
      },
      discoveredLinks: [],
    };
  }

  let slotAcquired = false;
  try {
    if (typeof options.acquireSlot === 'function') {
      await options.acquireSlot();
      slotAcquired = true;
    }

    const res = await fetchFn(normalized, {
      timeoutMs: clampTimeoutMs(options.timeoutMs),
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      allowedPorts: options.allowedPorts,
    });

    if (res.skippedContentType) {
      return {
        record: {
          url: normalized,
          finalUrl: res.finalUrl,
          source,
          depth,
          status: 'error',
          diffStatus: 'new',
          contentHash: null,
          httpStatus: res.statusCode,
          contentType: res.contentType || null,
          error: `Unsupported Content-Type: ${res.contentType}`,
          metadata: {
            title: null,
            description: null,
            canonical: null,
            lang: null,
            author: null,
            publishedAt: null,
            wordCount: 0,
            tokenEstimate: 0,
          },
          frontmatter: null,
          markdown: '',
          linksDiscovered: 0,
          byteLength: 0,
          durationMs: Date.now() - startedAt,
          fetchedAt: new Date().toISOString(),
        },
        discoveredLinks: [],
      };
    }

    // Handle HTTP 403/405/503/429 challenge walls before failing generically
    if (res.statusCode === 403 || res.statusCode === 405 || res.statusCode === 503 || res.statusCode === 429) {
      const probe = htmlToMarkdown(res.body, {
        baseUrl: res.finalUrl,
        httpStatus: res.statusCode,
        headers: res.headers,
        includeFrontmatter: false,
      });
      if (probe.blockReason === 'challenge_blocked' || res.statusCode === 429) {
        return {
          record: {
            url: normalized,
            finalUrl: res.finalUrl,
            source,
            depth,
            status: 'challenge_blocked',
            diffStatus: 'new',
            contentHash: null,
            httpStatus: res.statusCode,
            contentType: res.contentType || null,
            error: `Blocked by anti-bot challenge or rate limit (HTTP ${res.statusCode})`,
            metadata: probe.metadata,
            frontmatter: null,
            markdown: '',
            linksDiscovered: 0,
            byteLength: res.byteLength,
            durationMs: Date.now() - startedAt,
            fetchedAt: new Date().toISOString(),
          },
          discoveredLinks: [],
        };
      }
    }

    if (res.statusCode < 200 || res.statusCode >= 300) {
      return {
        record: {
          url: normalized,
          finalUrl: res.finalUrl,
          source,
          depth,
          status: 'error',
          diffStatus: 'new',
          contentHash: null,
          httpStatus: res.statusCode,
          contentType: res.contentType || null,
          error: `HTTP ${res.statusCode}`,
          metadata: {
            title: null,
            description: null,
            canonical: null,
            lang: null,
            author: null,
            publishedAt: null,
            wordCount: 0,
            tokenEstimate: 0,
          },
          frontmatter: null,
          markdown: '',
          linksDiscovered: 0,
          byteLength: res.byteLength,
          durationMs: Date.now() - startedAt,
          fetchedAt: new Date().toISOString(),
        },
        discoveredLinks: [],
      };
    }

    // Plain text / Markdown response (e.g. .md, llms.txt, llms-full.txt)
    if (isPlainOrMarkdownContentType(res.contentType)) {
      const md = res.body.trim();
      const stateKeyUrl = dedupUrlKey(normalized) || normalized;
      if (md.length === 0) {
        return {
          record: {
            url: normalized,
            finalUrl: res.finalUrl,
            source,
            depth,
            status: 'empty',
            diffStatus: 'new',
            contentHash: null,
            httpStatus: res.statusCode,
            contentType: res.contentType || null,
            error: 'Empty response body (unbilled).',
            metadata: {
              title: null,
              description: null,
              canonical: res.finalUrl,
              lang: null,
              author: null,
              publishedAt: null,
              wordCount: 0,
              tokenEstimate: 0,
            },
            frontmatter: null,
            markdown: '',
            linksDiscovered: 0,
            byteLength: res.byteLength,
            durationMs: Date.now() - startedAt,
            fetchedAt: new Date().toISOString(),
          },
          discoveredLinks: [],
        };
      }
      const wordCount = countWords(md);
      const tokenEstimate = md.length === 0 ? 0 : Math.ceil(md.length / 4);
      const contentHash = sha256Hex(md);
      const diffStatus = computeDiffStatus(contentHash, stateKeyUrl, options.previousHashes);
      const parsedLinks = parseLlmsTxt(md, res.finalUrl).urls;
      const metadata = {
        title: null,
        description: null,
        canonical: res.finalUrl,
        lang: null,
        author: null,
        publishedAt: null,
        wordCount,
        tokenEstimate,
      };
      const record = {
        url: normalized,
        finalUrl: res.finalUrl,
        source,
        depth,
        status: 'ok',
        diffStatus,
        contentHash,
        httpStatus: res.statusCode,
        contentType: res.contentType || null,
        error: null,
        metadata,
        frontmatter: includeFrontmatter ? buildFrontmatter(metadata) : null,
        markdown: md,
        linksDiscovered: parsedLinks.length,
        ...(includeChunks
          ? { ragChunks: chunkMarkdownForRag(md, chunkConfig) }
          : {}),
        byteLength: res.byteLength,
        durationMs: Date.now() - startedAt,
        fetchedAt: new Date().toISOString(),
      };
      return { record, discoveredLinks: parsedLinks };
    }

    // HTML -> Markdown single-pass conversion
    const converted = htmlToMarkdown(res.body, {
      baseUrl: res.finalUrl,
      httpStatus: res.statusCode,
      headers: res.headers,
      includeFrontmatter,
    });

    if (converted.blockReason === 'challenge_blocked' || converted.blockReason === 'spa_empty') {
      return {
        record: {
          url: normalized,
          finalUrl: res.finalUrl,
          source,
          depth,
          status: converted.blockReason,
          diffStatus: 'new',
          contentHash: null,
          httpStatus: res.statusCode,
          contentType: res.contentType || null,
          error:
            converted.blockReason === 'challenge_blocked'
              ? 'Detected WAF/bot challenge page (unbilled).'
              : 'Detected JS-only empty SPA shell (unbilled).',
          metadata: converted.metadata,
          frontmatter: null,
          markdown: '',
          linksDiscovered: converted.discoveredLinks.length,
          byteLength: res.byteLength,
          durationMs: Date.now() - startedAt,
          fetchedAt: new Date().toISOString(),
        },
        discoveredLinks: [],
      };
    }

    if (converted.markdown.trim().length === 0) {
      return {
        record: {
          url: normalized,
          finalUrl: res.finalUrl,
          source,
          depth,
          status: 'empty',
          diffStatus: 'new',
          contentHash: null,
          httpStatus: res.statusCode,
          contentType: res.contentType || null,
          error: 'No readable Markdown content extracted (unbilled).',
          metadata: converted.metadata,
          frontmatter: null,
          markdown: '',
          linksDiscovered: converted.discoveredLinks.length,
          byteLength: res.byteLength,
          durationMs: Date.now() - startedAt,
          fetchedAt: new Date().toISOString(),
        },
        discoveredLinks: converted.discoveredLinks,
      };
    }

    const stateKeyUrl = dedupUrlKey(normalized) || normalized;
    const diffStatus = computeDiffStatus(converted.contentHash, stateKeyUrl, options.previousHashes);
    const record = {
      url: normalized,
      finalUrl: res.finalUrl,
      source,
      depth,
      status: 'ok',
      diffStatus,
      contentHash: converted.contentHash,
      httpStatus: res.statusCode,
      contentType: res.contentType || null,
      error: null,
      metadata: converted.metadata,
      frontmatter: converted.frontmatter,
      markdown: converted.markdown,
      linksDiscovered: converted.discoveredLinks.length,
      ...(includeChunks
        ? {
            ragChunks:
              diffStatus === 'unchanged' && options.skipChunksWhenUnchanged
                ? []
                : chunkMarkdownForRag(converted.markdown, chunkConfig),
          }
        : {}),
      byteLength: res.byteLength,
      durationMs: Date.now() - startedAt,
      fetchedAt: new Date().toISOString(),
    };

    return { record, discoveredLinks: converted.discoveredLinks };
  } catch (err) {
    const isSsrf = err instanceof SsrfBlockedError;
    return {
      record: {
        url: normalized,
        finalUrl: null,
        source,
        depth,
        status: isSsrf ? 'blocked' : 'error',
        diffStatus: 'new',
        contentHash: null,
        httpStatus: isSsrf ? 403 : err?.statusCode || null,
        contentType: null,
        error: err?.message || String(err),
        metadata: {
          title: null,
          description: null,
          canonical: null,
          lang: null,
          author: null,
          publishedAt: null,
          wordCount: 0,
          tokenEstimate: 0,
        },
        frontmatter: null,
        markdown: '',
        linksDiscovered: 0,
        byteLength: 0,
        durationMs: Date.now() - startedAt,
        fetchedAt: new Date().toISOString(),
      },
      discoveredLinks: [],
    };
  } finally {
    if (slotAcquired && typeof options.releaseSlot === 'function') {
      options.releaseSlot();
    }
  }
}

/**
 * Crawl one or more start URLs with optional `/llms.txt`, `/llms-full.txt`, and `/sitemap.xml`
 * auto-discovery, glob filtering, incremental SHA-256 diffing, RAG chunking, and
 * `collectRecords: false` streaming for constant low RAM usage.
 *
 * @param {Array<string | { url: string }>} rawStartUrls
 * @param {object} [options]
 * @param {number} [options.maxPages=50]
 * @param {number} [options.maxPagesCap=5000]
 * @param {number} [options.maxDepth=2]
 * @param {boolean} [options.sameOriginOnly=true]
 * @param {boolean} [options.useSitemap=true]
 * @param {boolean} [options.useLlmsTxt=true]
 * @param {string[]} [options.includeGlobs]
 * @param {string[]} [options.excludeGlobs]
 * @param {boolean} [options.includeFrontmatter=true]
 * @param {boolean} [options.includeRagChunks=false]
 * @param {number} [options.chunkChars]
 * @param {number} [options.overlapChars]
 * @param {Record<string, string>} [options.previousHashes]
 * @param {boolean} [options.collectRecords=true]
 * @param {(record: any, idx: number) => Promise<{ keep?: boolean, stop?: boolean } | void>} [options.onResult]
 * @param {number} [options.maxConcurrency=5]
 * @param {number} [options.timeoutMs=8000]
 * @param {AbortSignal} [options.signal]
 * @param {typeof safeFetchText} [options.fetchFn]
 * @param {(hostname: string) => Promise<Array<{ address: string, family: number }>>} [options.dnsLookup]
 * @param {Set<number>} [options.allowedPorts]
 * @param {() => Promise<void> | void} [options.acquireSlot]
 * @param {() => void} [options.releaseSlot]
 */
export async function crawlSite(rawStartUrls, options = {}) {
  const startedAt = Date.now();
  const startUrls = normalizeStartUrls(rawStartUrls);
  if (startUrls.length === 0) {
    throw new ValidationError('`startUrls` must contain at least one valid http(s) URL.');
  }

  const maxPagesCap = Number.isFinite(Number(options.maxPagesCap))
    ? Math.max(1, Math.floor(Number(options.maxPagesCap)))
    : MAX_ALLOWED_PAGES;
  const maxPages = clampMaxPages(options.maxPages, maxPagesCap);
  const maxDepth = clampMaxDepth(options.maxDepth);
  const sameOriginOnly = options.sameOriginOnly !== false;
  const useSitemap = options.useSitemap !== false;
  const useLlmsTxt = options.useLlmsTxt !== false;
  const includeGlobs = Array.isArray(options.includeGlobs) ? options.includeGlobs.slice(0, 50) : [];
  const excludeGlobs = Array.isArray(options.excludeGlobs) ? options.excludeGlobs.slice(0, 50) : [];
  const maxConcurrency = clampConcurrency(options.maxConcurrency);
  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const collectRecords = options.collectRecords !== false;
  const onResult = typeof options.onResult === 'function' ? options.onResult : null;

  const allowedOrigins = new Set();
  for (const u of startUrls) {
    const o = getOrigin(u);
    if (o) allowedOrigins.add(o);
  }

  const queue = [];
  const seen = new Set();

  const tryEnqueue = (rawCandidate, depth, source, bypassGlobs = false) => {
    const norm = normalizeUrl(rawCandidate);
    const dedup = norm ? dedupUrlKey(norm) : null;
    if (!norm || !dedup || seen.has(dedup)) return false;
    if (isSkippableAssetUrl(norm)) return false;
    if (sameOriginOnly) {
      const origin = getOrigin(norm);
      if (!origin || !allowedOrigins.has(origin)) return false;
    }
    if (!bypassGlobs && !matchesUrlFilters(norm, includeGlobs, excludeGlobs)) return false;
    // Cap queue growth to prevent 256 MB RAM bloat on massive sites
    if (queue.length >= Math.max(maxPages * 4, 200)) return false;
    seen.add(dedup);
    queue.push({ url: norm, depth, source });
    return true;
  };

  // Start URLs are always enqueued even if they don't match includeGlobs (e.g. root docs URL)
  for (const u of startUrls) {
    tryEnqueue(u, 0, 'start_url', includeGlobs.length === 0 ? false : true);
  }

  const llmsTxtDiscovery = [];
  const sitemapDiscovery = [];

  // Run llms.txt & sitemap discovery only when crawling more than a single depth-0 page.
  // Bound origins proportionally to maxPages so tiny crawls cannot fire dozens of unbilled probes.
  const shouldDiscover = (useLlmsTxt || useSitemap) && (maxPages > 1 || maxDepth > 0);
  if (shouldDiscover && !options.signal?.aborted) {
    const maxDiscoveryOrigins = Math.min(MAX_DISCOVERY_ORIGINS, Math.max(1, Math.ceil(maxPages / 2)));
    const originsToProbe = [...allowedOrigins].slice(0, maxDiscoveryOrigins);
    const discoveryTasks = originsToProbe.map(async (origin) => {
      const [llmsInfo, sitemapInfo] = await Promise.all([
        useLlmsTxt
          ? fetchLlmsTxtForSite(origin, {
              fetchFn: options.fetchFn,
              timeoutMs,
              signal: options.signal,
              dnsLookup: options.dnsLookup,
              allowedPorts: options.allowedPorts,
              acquireSlot: options.acquireSlot,
              releaseSlot: options.releaseSlot,
              includeFullText: false,
            }).catch(() => null)
          : Promise.resolve(null),
        useSitemap
          ? discoverSitemapUrls(origin, {
              fetchFn: options.fetchFn,
              timeoutMs,
              maxPages,
              signal: options.signal,
              dnsLookup: options.dnsLookup,
              allowedPorts: options.allowedPorts,
              acquireSlot: options.acquireSlot,
              releaseSlot: options.releaseSlot,
            }).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (llmsInfo) {
        llmsTxtDiscovery.push({
          origin,
          llmsTxtFound: llmsInfo.llmsTxt.found,
          llmsTxtUrl: llmsInfo.llmsTxt.url,
          llmsTxtLinksCount: llmsInfo.llmsTxt.urls.length,
          llmsFullTxtFound: llmsInfo.llmsFullTxt.found,
          llmsFullTxtUrl: llmsInfo.llmsFullTxt.url,
          llmsFullTxtWordCount: llmsInfo.llmsFullTxt.wordCount,
          llmsFullTxtTokenEstimate: llmsInfo.llmsFullTxt.tokenEstimate,
        });
        for (const u of llmsInfo.llmsTxt.urls) {
          tryEnqueue(u, 1, 'llms_txt');
        }
      }

      if (sitemapInfo) {
        sitemapDiscovery.push({
          origin,
          found: sitemapInfo.found,
          urlsDiscovered: sitemapInfo.urls.length,
          sitemapsChecked: sitemapInfo.sitemapsChecked,
        });
        for (const u of sitemapInfo.urls) {
          tryEnqueue(u, 1, 'sitemap');
        }
      }
    });

    await Promise.all(discoveryTasks);
  }

  const records = [];
  const normalizedPrevHashes = Object.create(null);
  const updatedHashes = Object.create(null);
  let hashEntryCount = 0;
  if (options.previousHashes && typeof options.previousHashes === 'object') {
    for (const [k, v] of Object.entries(options.previousHashes)) {
      if (hashEntryCount >= MAX_STATE_ENTRIES) break;
      if (typeof v === 'string' && v) {
        const dk = dedupUrlKey(k) || k;
        if (!Object.hasOwn(normalizedPrevHashes, dk)) {
          hashEntryCount++;
        }
        normalizedPrevHashes[dk] = v;
        updatedHashes[dk] = v;
      }
    }
  }

  let stopRequested = false;
  let claimedCount = 0;
  let emittedIdx = 0;
  let pagesCrawled = 0;
  let pagesOk = 0;
  let pagesNew = 0;
  let pagesUpdated = 0;
  let pagesUnchanged = 0;
  let pagesChallengeBlocked = 0;
  let pagesSpaEmpty = 0;
  let pagesEmpty = 0;
  let pagesBlocked = 0;
  let pagesError = 0;
  let totalWords = 0;
  let totalTokensEstimate = 0;

  const tallyRecord = (record) => {
    pagesCrawled++;
    if (record.status === 'ok') {
      pagesOk++;
      if (record.diffStatus === 'new') pagesNew++;
      else if (record.diffStatus === 'updated') pagesUpdated++;
      else if (record.diffStatus === 'unchanged') pagesUnchanged++;
      totalWords += record.metadata?.wordCount || 0;
      totalTokensEstimate += record.metadata?.tokenEstimate || 0;
      if (record.contentHash) {
        const dk = dedupUrlKey(record.url) || record.url;
        const isNewKey = !Object.hasOwn(updatedHashes, dk);
        if (!isNewKey || hashEntryCount < MAX_STATE_ENTRIES) {
          updatedHashes[dk] = record.contentHash;
          if (isNewKey) hashEntryCount++;
        }
      }
    } else if (record.status === 'challenge_blocked') {
      pagesChallengeBlocked++;
    } else if (record.status === 'spa_empty') {
      pagesSpaEmpty++;
    } else if (record.status === 'empty') {
      pagesEmpty++;
    } else if (record.status === 'blocked') {
      pagesBlocked++;
    } else {
      pagesError++;
    }
  };

  async function worker() {
    while (true) {
      if (stopRequested || options.signal?.aborted) return;
      if (claimedCount >= maxPages) return;
      const item = queue.shift();
      if (!item) return;

      claimedCount++;
      const { record, discoveredLinks } = await crawlSingleUrl(item.url, {
        source: item.source,
        depth: item.depth,
        includeFrontmatter: options.includeFrontmatter,
        includeRagChunks: resolveIncludeRagChunks(options),
        ragChunks: options.ragChunks,
        chunkChars: options.chunkChars,
        overlapChars: options.overlapChars,
        skipChunksWhenUnchanged: options.skipChunksWhenUnchanged,
        previousHashes: normalizedPrevHashes,
        fetchFn: options.fetchFn,
        timeoutMs,
        signal: options.signal,
        dnsLookup: options.dnsLookup,
        allowedPorts: options.allowedPorts,
        acquireSlot: options.acquireSlot,
        releaseSlot: options.releaseSlot,
      });

      // Enqueue newly discovered links if within depth and not stopping
      if (!stopRequested && (record.status === 'ok' || record.status === 'empty') && item.depth < maxDepth && discoveredLinks.length > 0) {
        for (const nextLink of discoveredLinks) {
          tryEnqueue(nextLink, item.depth + 1, 'link');
        }
      }

      const idx = emittedIdx++;
      let keep = true;
      if (onResult) {
        const decision = await onResult(record, idx);
        if (decision && decision.keep === false) keep = false;
        if (decision && decision.stop === true) stopRequested = true;
      }

      if (!keep) {
        if (stopRequested) return;
        continue;
      }

      tallyRecord(record);
      if (collectRecords) {
        records.push(record);
      }

      if (stopRequested) return;
    }
  }

  const workerCount = Math.min(maxConcurrency, maxPages);
  if (queue.length === 1 && maxDepth > 0 && maxPages > 1 && workerCount > 1 && !stopRequested) {
    const seed = queue.shift();
    claimedCount++;
    const { record, discoveredLinks } = await crawlSingleUrl(seed.url, {
      source: seed.source,
      depth: seed.depth,
      includeFrontmatter: options.includeFrontmatter,
      includeRagChunks: resolveIncludeRagChunks(options),
      ragChunks: options.ragChunks,
      chunkChars: options.chunkChars,
      overlapChars: options.overlapChars,
      skipChunksWhenUnchanged: options.skipChunksWhenUnchanged,
      previousHashes: normalizedPrevHashes,
      fetchFn: options.fetchFn,
      timeoutMs,
      signal: options.signal,
      dnsLookup: options.dnsLookup,
      allowedPorts: options.allowedPorts,
      acquireSlot: options.acquireSlot,
      releaseSlot: options.releaseSlot,
    });

    if ((record.status === 'ok' || record.status === 'empty') && seed.depth < maxDepth) {
      for (const nextLink of discoveredLinks) {
        tryEnqueue(nextLink, seed.depth + 1, 'link');
      }
    }

    const idx = emittedIdx++;
    let keep = true;
    if (onResult) {
      const decision = await onResult(record, idx);
      if (decision && decision.keep === false) keep = false;
      if (decision && decision.stop === true) stopRequested = true;
    }
    if (keep) {
      tallyRecord(record);
      if (collectRecords) records.push(record);
    }
  }

  if (!stopRequested && queue.length > 0 && claimedCount < maxPages) {
    const activeWorkers = Math.min(workerCount, maxPages - claimedCount);
    await Promise.all(Array.from({ length: activeWorkers }, () => worker()));
  }

  const summary = {
    requestedStartUrls: startUrls.length,
    maxPages,
    maxDepth,
    sameOriginOnly,
    pagesCrawled,
    pagesOk,
    pagesNew,
    pagesUpdated,
    pagesUnchanged,
    pagesChallengeBlocked,
    pagesSpaEmpty,
    pagesEmpty,
    pagesBlocked,
    pagesError,
    totalWords,
    totalTokensEstimate,
    queueRemaining: queue.length,
    llmsTxtDiscovery,
    sitemapDiscovery,
    durationMs: Date.now() - startedAt,
  };

  return {
    records,
    summary,
    updatedHashes,
  };
}
