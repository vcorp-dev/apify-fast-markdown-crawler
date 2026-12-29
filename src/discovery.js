import { decodeEntities } from './html-to-markdown.js';

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'yclid',
]);

/**
 * Normalize an HTTP(S) URL while preserving the pathname's trailing slash so strict
 * trailing-slash servers do not incur wasted redirect hops.
 * Returns null for invalid or non-HTTP(S) URLs.
 *
 * @param {string} rawUrl
 * @param {string} [baseUrl]
 * @returns {string | null}
 */
export function normalizeUrl(rawUrl, baseUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let url;
  try {
    url = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;

  url.hash = '';
  url.hostname = url.hostname.toLowerCase();

  // Remove common tracking query parameters
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();

  return url.toString();
}

/**
 * Compute a canonical deduplication/state key for a URL (strips a single trailing
 * slash on non-root paths without altering the URL used for HTTP fetching).
 *
 * @param {string} rawUrl
 * @param {string} [baseUrl]
 * @returns {string | null}
 */
export function dedupUrlKey(rawUrl, baseUrl) {
  const norm = normalizeUrl(rawUrl, baseUrl);
  if (!norm) return null;
  try {
    const u = new URL(norm);
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return norm;
  }
}

/**
 * Extract origin string safely (`https://example.com`).
 * @param {string} rawUrl
 * @returns {string | null}
 */
export function getOrigin(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * ReDoS-free wildcard glob matcher using two-pointer/backtrack-bounded O(n * m) DP.
 * Supports `*` (any chars except nothing — matches across `/`, same as Apify glob semantics),
 * `**` (any chars), and `?` (single char). Case-insensitive.
 *
 * @param {string} pattern
 * @param {string} input
 * @returns {boolean}
 */
export function matchGlob(pattern, input) {
  const p = String(pattern || '').toLowerCase();
  const s = String(input || '').toLowerCase();
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < s.length) {
    if (pi < p.length && p[pi] === '*') {
      // Collapse consecutive '*' (e.g. '**' -> '*')
      while (pi < p.length && p[pi] === '*') pi++;
      starPi = pi - 1;
      starSi = si;
    } else if (pi < p.length && (p[pi] === '?' || p[pi] === s[si])) {
      pi++;
      si++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
    } else {
      return false;
    }
  }

  while (pi < p.length && p[pi] === '*') pi++;
  return pi === p.length;
}

/**
 * Check whether a URL passes optional includeGlobs and excludeGlobs filters.
 * @param {string} url
 * @param {string[]} [includeGlobs]
 * @param {string[]} [excludeGlobs]
 * @returns {boolean}
 */
export function matchesUrlFilters(url, includeGlobs = [], excludeGlobs = []) {
  if (Array.isArray(excludeGlobs) && excludeGlobs.length > 0) {
    for (const pat of excludeGlobs) {
      if (pat && matchGlob(pat, url)) return false;
    }
  }
  if (Array.isArray(includeGlobs) && includeGlobs.length > 0) {
    const active = includeGlobs.filter(Boolean);
    if (active.length > 0) {
      return active.some((pat) => matchGlob(pat, url));
    }
  }
  return true;
}

/**
 * Strip XML comments (`<!-- ... -->`) in strictly O(n) linear time.
 * @param {string} xml
 * @returns {string}
 */
function stripXmlComments(xml) {
  let out = '';
  let i = 0;
  const len = xml.length;
  while (i < len) {
    const start = xml.indexOf('<!--', i);
    if (start === -1) {
      out += xml.slice(i);
      break;
    }
    out += xml.slice(i, start);
    const end = xml.indexOf('-->', start + 4);
    i = end === -1 ? len : end + 3;
  }
  return out;
}

/**
 * Linear single-pass XML `<loc>` extractor for sitemaps and sitemap indexes.
 * Strips XML comments first and distinguishes `<sitemapindex>` element tags from
 * `<loc>` URL text (zero false positives, zero regex backtracking).
 *
 * @param {string} xml
 * @param {string} [baseUrl]
 * @returns {{ urls: string[], childSitemaps: string[], isIndex: boolean }}
 */
export function parseSitemapXml(xml, baseUrl) {
  const src = stripXmlComments(String(xml || ''));
  const lower = src.toLowerCase();
  const urls = [];
  const childSitemaps = [];
  const seen = new Set();

  let isIndex = false;
  let inSitemapElem = false;
  let i = 0;
  const len = lower.length;

  while (i < len) {
    const lt = lower.indexOf('<', i);
    if (lt === -1) break;

    if (lower.startsWith('<sitemapindex', lt)) {
      const ch = lower.charCodeAt(lt + 13);
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47) {
        isIndex = true;
      }
      i = lt + 13;
      continue;
    }

    if (lower.startsWith('<sitemap', lt)) {
      const ch = lower.charCodeAt(lt + 8);
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        inSitemapElem = true;
      }
      i = lt + 8;
      continue;
    }

    if (lower.startsWith('</sitemap', lt)) {
      const ch = lower.charCodeAt(lt + 9);
      if (ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        inSitemapElem = false;
      }
      i = lt + 9;
      continue;
    }

    if (lower.startsWith('<loc', lt)) {
      const afterName = lower.charCodeAt(lt + 4);
      if (afterName !== 62 && afterName !== 32 && afterName !== 9 && afterName !== 10 && afterName !== 13) {
        i = lt + 4;
        continue;
      }
      const scanEnd = Math.min(len, lt + 260);
      let gt = -1;
      for (let k = lt + 4; k < scanEnd; k++) {
        if (src.charCodeAt(k) === 62) {
          gt = k;
          break;
        }
      }
      if (gt === -1) {
        i = lt + 4;
        continue;
      }
      const close = lower.indexOf('</loc>', gt + 1);
      if (close === -1) break;

      let raw = src.slice(gt + 1, close).trim();
      if (raw.startsWith('<![CDATA[') && raw.endsWith(']]>')) {
        raw = raw.slice(9, -3).trim();
      }
      raw = decodeEntities(raw).trim();
      const norm = normalizeUrl(raw, baseUrl);
      const dedup = norm ? dedupUrlKey(norm) : null;
      if (norm && dedup && !seen.has(dedup)) {
        seen.add(dedup);
        if (inSitemapElem || isIndex) {
          childSitemaps.push(norm);
        } else {
          urls.push(norm);
        }
      }
      i = close + 6;
      continue;
    }

    i = lt + 1;
  }

  return { urls, childSitemaps, isIndex };
}

/**
 * Bounded forward character search to prevent O(n^2) scanning on adversarial inputs.
 * @param {string} src
 * @param {number} targetCode
 * @param {number} start
 * @param {number} maxEnd
 * @returns {number}
 */
function findCharCodeBounded(src, targetCode, start, maxEnd) {
  const limit = Math.min(src.length, maxEnd);
  for (let k = start; k < limit; k++) {
    if (src.charCodeAt(k) === targetCode) return k;
  }
  return -1;
}

/**
 * Extract Markdown links `[Title](url)` and bare HTTP(S) URLs from `/llms.txt` in O(n) time.
 * Zero regex backtracking.
 *
 * @param {string} text
 * @param {string} [baseUrl]
 * @returns {{ links: Array<{ title: string | null, url: string }>, urls: string[] }}
 */
export function parseLlmsTxt(text, baseUrl) {
  const src = String(text || '');
  const links = [];
  const urls = [];
  const seen = new Set();

  const record = (rawUrl, title) => {
    // Trim trailing punctuation from bare URLs
    let cleaned = rawUrl.trim();
    while (
      cleaned.length > 0 &&
      (cleaned.endsWith('.') ||
        cleaned.endsWith(',') ||
        cleaned.endsWith(';') ||
        cleaned.endsWith(')') ||
        cleaned.endsWith(']') ||
        cleaned.endsWith('>') ||
        cleaned.endsWith('"') ||
        cleaned.endsWith("'"))
    ) {
      cleaned = cleaned.slice(0, -1);
    }
    const norm = normalizeUrl(cleaned, baseUrl);
    const dedup = norm ? dedupUrlKey(norm) : null;
    if (!norm || !dedup || seen.has(dedup)) return;
    seen.add(dedup);
    links.push({ title: title ? title.trim() : null, url: norm });
    urls.push(norm);
  };

  let i = 0;
  const len = src.length;
  while (i < len) {
    // Markdown link [title](url) with strictly bounded scans (prevents O(n^2) CPU DoS)
    if (src.charCodeAt(i) === 91) {
      const closeBracket = findCharCodeBounded(src, 93, i + 1, i + 256);
      if (closeBracket !== -1 && src.charCodeAt(closeBracket + 1) === 40) {
        const closeParen = findCharCodeBounded(src, 41, closeBracket + 2, closeBracket + 2048);
        if (closeParen !== -1) {
          const title = src.slice(i + 1, closeBracket).trim();
          const inside = src.slice(closeBracket + 2, closeParen).trim();
          const spaceIdx = inside.indexOf(' ');
          const target = spaceIdx === -1 ? inside : inside.slice(0, spaceIdx);
          if (target) {
            record(target, title || null);
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Bare https:// or http:// URL
    if (src.startsWith('https://', i) || src.startsWith('http://', i)) {
      let end = i;
      while (end < len) {
        const c = src.charCodeAt(end);
        if (c <= 32 || c === 41 || c === 93 || c === 62 || c === 34 || c === 39) break;
        end++;
      }
      record(src.slice(i, end), null);
      i = end;
      continue;
    }

    i++;
  }

  return { links, urls };
}

const SKIP_EXTENSION_SET = new Set([
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.7z',
  '.rar',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
  '.avif',
  '.mp4',
  '.webm',
  '.mov',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.css',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.map',
  '.exe',
  '.dmg',
  '.apk',
  '.bin',
  '.iso',
  '.csv',
  '.xlsx',
  '.docx',
  '.pptx',
]);

/**
 * Return true if a URL path clearly points to a non-HTML binary/asset file.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSkippableAssetUrl(rawUrl) {
  try {
    const p = new URL(rawUrl).pathname.toLowerCase();
    const dot = p.lastIndexOf('.');
    if (dot === -1) return false;
    const slash = p.lastIndexOf('/');
    if (dot < slash) return false;
    return SKIP_EXTENSION_SET.has(p.slice(dot));
  } catch {
    return false;
  }
}

/**
 * Normalize a list of startUrls accepting either plain URL strings or Apify `{ url }` objects.
 * @param {any} rawStartUrls
 * @returns {string[]}
 */
export function normalizeStartUrls(rawStartUrls) {
  if (!Array.isArray(rawStartUrls)) return [];
  const out = [];
  const seen = new Set();

  for (const item of rawStartUrls) {
    const candidate =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof item.url === 'string'
          ? item.url
          : null;
    if (!candidate) continue;
    const norm = normalizeUrl(candidate);
    const dedup = norm ? dedupUrlKey(norm) : null;
    if (norm && dedup && !seen.has(dedup)) {
      seen.add(dedup);
      out.push(norm);
    }
  }
  return out;
}
