import crypto from 'node:crypto';

const NAMED_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
  ['ensp', ' '],
  ['emsp', ' '],
  ['thinsp', ' '],
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['hellip', '\u2026'],
  ['copy', '\u00a9'],
  ['reg', '\u00ae'],
  ['trade', '\u2122'],
  ['bull', '\u2022'],
  ['middot', '\u00b7'],
  ['times', '\u00d7'],
  ['divide', '\u00f7'],
  ['plusmn', '\u00b1'],
  ['laquo', '\u00ab'],
  ['raquo', '\u00bb'],
  ['para', ''],
  ['sect', '\u00a7'],
  ['deg', '\u00b0'],
  ['euro', '\u20ac'],
  ['pound', '\u00a3'],
  ['yen', '\u00a5'],
  ['cent', '\u00a2'],
  ['larr', '\u2190'],
  ['rarr', '\u2192'],
  ['uarr', '\u2191'],
  ['darr', '\u2193'],
  ['harr', '\u2194'],
  ['ne', '\u2260'],
  ['le', '\u2264'],
  ['ge', '\u2265'],
  ['minus', '-'],
  ['zwj', ''],
  ['zwnj', ''],
  ['shy', ''],
]);

const RAW_TEXT_TAGS = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'title']);
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

// Tags whose subtrees are completely stripped from Markdown output
const STRIP_CONTENT_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'math',
  'nav',
  'footer',
  'aside',
  'form',
  'button',
  'select',
  'option',
  'optgroup',
  'textarea',
  'iframe',
  'object',
  'embed',
  'canvas',
  'head',
  'dialog',
]);

// Tags whose subtrees should NOT even be scanned for links
const STRIP_LINK_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'head']);

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

const STRIP_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary', 'search']);

const BOILERPLATE_TOKEN_PATTERNS = [
  'cookie-banner',
  'cookiebanner',
  'cookie-consent',
  'cookieconsent',
  'cookie-notice',
  'cookienotice',
  'cookie-modal',
  'cookie-popup',
  'cookie-wall',
  'cookie-bar',
  'cookie-overlay',
  'cookie-dialog',
  'cookie-preferences',
  'cookie-settings',
  'onetrust-consent-sdk',
  'onetrust-banner-sdk',
  'cybotcookiebotdialog',
  'cc-banner',
  'cc-window',
  'gdpr-banner',
  'gdpr-consent',
  'consent-banner',
  'consent-modal',
  'skip-link',
  'skip-to-content',
  'sr-only',
  'screen-reader-text',
  'table-of-contents',
  'breadcrumbs',
  'breadcrumb',
];

const BOILERPLATE_TOKEN_SET = new Set(BOILERPLATE_TOKEN_PATTERNS);

const PRESERVE_TAGS = new Set(['html', 'body', 'main', 'article']);

const HEADING_TAGS = new Map([
  ['h1', 1],
  ['h2', 2],
  ['h3', 3],
  ['h4', 4],
  ['h5', 5],
  ['h6', 6],
]);

/**
 * Single-pass O(n) HTML entity decoder (named, decimal, and hex entities).
 * @param {string} input
 * @returns {string}
 */
export function decodeEntities(input) {
  if (!input || !input.includes('&')) return input || '';
  const len = input.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const amp = input.indexOf('&', i);
    if (amp === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const semi = input.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 12) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const entity = input.slice(amp + 1, semi);
    let replacement = null;

    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (hex.length > 0 && isAllHex(hex)) {
        const cp = Number.parseInt(hex, 16);
        replacement = safeFromCodePoint(cp);
      }
    } else if (entity.startsWith('#')) {
      const dec = entity.slice(1);
      if (dec.length > 0 && isAllDigits(dec)) {
        const cp = Number.parseInt(dec, 10);
        replacement = safeFromCodePoint(cp);
      }
    } else {
      const lower = entity.toLowerCase();
      if (NAMED_ENTITIES.has(lower)) {
        replacement = NAMED_ENTITIES.get(lower);
      }
    }

    if (replacement !== null) {
      out += replacement;
      i = semi + 1;
    } else {
      out += '&';
      i = amp + 1;
    }
  }
  return out;
}

function isAllDigits(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function isAllHex(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
    if (!ok) return false;
  }
  return true;
}

function safeFromCodePoint(cp) {
  if (!Number.isInteger(cp) || cp <= 0 || cp > 0x10ffff) return '';
  if (cp >= 0xd800 && cp <= 0xdfff) return '';
  if (cp === 0xa0) return ' ';
  return String.fromCodePoint(cp);
}

function isAsciiWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isTagNameChar(code) {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 95 || // _
    code === 58 // :
  );
}

/**
 * Parse attributes inside a start tag body in strictly linear O(len) time.
 * @param {string} src
 * @param {number} start
 * @param {number} end
 * @returns {{ attrs: Record<string, string>, selfClosing: boolean }}
 */
function parseAttributes(src, start, end) {
  const attrs = Object.create(null);
  let i = start;
  let selfClosing = false;

  while (i < end) {
    while (i < end && isAsciiWhitespace(src.charCodeAt(i))) i++;
    if (i >= end) break;
    if (src.charCodeAt(i) === 47) {
      // '/'
      selfClosing = true;
      i++;
      continue;
    }

    const nameStart = i;
    while (
      i < end &&
      !isAsciiWhitespace(src.charCodeAt(i)) &&
      src.charCodeAt(i) !== 61 && // '='
      src.charCodeAt(i) !== 47 // '/'
    ) {
      i++;
    }
    const name = src.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }

    while (i < end && isAsciiWhitespace(src.charCodeAt(i))) i++;
    let value = '';
    if (i < end && src.charCodeAt(i) === 61) {
      i++;
      while (i < end && isAsciiWhitespace(src.charCodeAt(i))) i++;
      if (i < end) {
        const quote = src.charCodeAt(i);
        if (quote === 34 || quote === 39) {
          i++;
          const valStart = i;
          const closeIdx = src.indexOf(quote === 34 ? '"' : "'", i);
          if (closeIdx !== -1 && closeIdx < end) {
            value = src.slice(valStart, closeIdx);
            i = closeIdx + 1;
          } else {
            value = src.slice(valStart, end);
            i = end;
          }
        } else {
          const valStart = i;
          while (i < end && !isAsciiWhitespace(src.charCodeAt(i))) i++;
          value = src.slice(valStart, i);
        }
      }
    }

    if (!(name in attrs)) {
      attrs[name] = value;
    }
  }

  return { attrs, selfClosing };
}

/**
 * Find the closing `>` of a tag while respecting single/double quotes (linear forward scan).
 * @param {string} src
 * @param {number} from
 * @returns {number}
 */
function findTagClose(src, from) {
  const len = src.length;
  let i = from;
  let quote = 0;

  while (i < len) {
    const ch = src.charCodeAt(i);
    if (quote !== 0) {
      if (ch === quote) quote = 0;
    } else if (ch === 34 || ch === 39) {
      quote = ch;
    } else if (ch === 62) {
      return i;
    } else if (ch === 60 && i > from + 1) {
      // Unclosed tag followed by another '<' — bail to avoid quadratic scanning
      return -1;
    }
    i++;
  }
  return -1;
}

/**
 * Strictly linear O(n) single-pass HTML tokenizer.
 * Emits `{ type: 'start' | 'end' | 'text', tag?, attrs?, selfClosing?, text? }`.
 *
 * @param {string} html
 */
export function tokenizeHtml(html) {
  const src = String(html || '');
  const lower = src.toLowerCase();
  const len = src.length;
  const tokens = [];
  let i = 0;
  let textStart = 0;

  const flushText = (end) => {
    if (end > textStart) {
      tokens.push({ type: 'text', text: src.slice(textStart, end) });
    }
  };

  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      flushText(len);
      break;
    }

    if (lt + 1 >= len) {
      flushText(len);
      break;
    }

    // Comment <!-- ... -->
    if (src.startsWith('<!--', lt)) {
      flushText(lt);
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      textStart = i;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (src.startsWith('<![CDATA[', lt)) {
      flushText(lt);
      const end = src.indexOf(']]>', lt + 9);
      if (end === -1) {
        tokens.push({ type: 'text', text: src.slice(lt + 9) });
        i = len;
      } else {
        tokens.push({ type: 'text', text: src.slice(lt + 9, end) });
        i = end + 3;
      }
      textStart = i;
      continue;
    }

    // Declaration / processing instruction <!DOCTYPE ...> or <?xml ...?>
    const nextCode = src.charCodeAt(lt + 1);
    if (nextCode === 33 || nextCode === 63) {
      flushText(lt);
      const gt = src.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      textStart = i;
      continue;
    }

    // End tag </tag> (bounded forward scan to prevent O(n^2) CPU DoS)
    if (nextCode === 47) {
      let j = lt + 2;
      while (j < len && isTagNameChar(src.charCodeAt(j))) j++;
      if (j > lt + 2) {
        const scanEnd = Math.min(len, j + 128);
        let gt = -1;
        for (let k = j; k < scanEnd; k++) {
          const ch = src.charCodeAt(k);
          if (ch === 62) {
            gt = k;
            break;
          }
          if (ch === 60) break;
        }
        if (gt !== -1) {
          flushText(lt);
          const tag = lower.slice(lt + 2, j);
          tokens.push({ type: 'end', tag });
          i = gt + 1;
          textStart = i;
          continue;
        }
      }
      i = lt + 1;
      continue;
    }

    // Start tag <tag ...>
    if (
      (nextCode >= 97 && nextCode <= 122) ||
      (nextCode >= 65 && nextCode <= 90)
    ) {
      let j = lt + 1;
      while (j < len && isTagNameChar(src.charCodeAt(j))) j++;
      const afterName = j < len ? src.charCodeAt(j) : -1;
      if (
        afterName === 62 || // '>'
        afterName === 47 || // '/'
        isAsciiWhitespace(afterName)
      ) {
        const gt = afterName === 62 ? j : findTagClose(src, j);
        if (gt !== -1) {
          flushText(lt);
          const tag = lower.slice(lt + 1, j);
          const { attrs, selfClosing: attrSelfClose } =
            gt > j ? parseAttributes(src, j, gt) : { attrs: Object.create(null), selfClosing: false };
          const selfClosing = attrSelfClose || VOID_TAGS.has(tag);
          tokens.push({ type: 'start', tag, attrs, selfClosing });
          i = gt + 1;
          textStart = i;

          // Consume raw-text content linearly until matching </tag>
          if (!selfClosing && RAW_TEXT_TAGS.has(tag)) {
            const closeNeedle = `</${tag}`;
            let searchFrom = i;
            let rawEnd = -1;
            let closeAfter = len;
            while (searchFrom < len) {
              const found = lower.indexOf(closeNeedle, searchFrom);
              if (found === -1) break;
              const charAfter = lower.charCodeAt(found + closeNeedle.length);
              if (
                Number.isNaN(charAfter) ||
                charAfter === 62 ||
                charAfter === 47 ||
                isAsciiWhitespace(charAfter)
              ) {
                rawEnd = found;
                const closeGt = src.indexOf('>', found + closeNeedle.length);
                closeAfter = closeGt === -1 ? len : closeGt + 1;
                break;
              }
              searchFrom = found + closeNeedle.length;
            }
            if (rawEnd !== -1) {
              if (rawEnd > i) {
                tokens.push({ type: 'text', text: src.slice(i, rawEnd) });
              }
              tokens.push({ type: 'end', tag });
              i = closeAfter;
              textStart = i;
            } else {
              if (len > i) {
                tokens.push({ type: 'text', text: src.slice(i) });
              }
              i = len;
              textStart = len;
            }
          }
          continue;
        }
      }
    }

    // Stray '<' character — emit as literal text and move on
    i = lt + 1;
  }

  return tokens;
}

function hasBoilerplateToken(tag, attrs) {
  if (PRESERVE_TAGS.has(tag)) return false;
  if (!attrs) return false;
  if ('hidden' in attrs) return true;
  if (attrs['aria-hidden'] && attrs['aria-hidden'].toLowerCase() === 'true') return true;
  if (attrs.role && STRIP_ROLES.has(attrs.role.toLowerCase().trim())) return true;

  const id = (attrs.id || '').toLowerCase();
  const cls = (attrs.class || '').toLowerCase();
  if (!id && !cls) return false;

  const combined = `${id} ${cls}`;
  const parts = combined.split(/[\s_,;]+/);
  for (let i = 0; i < parts.length; i++) {
    const token = parts[i];
    if (!token) continue;
    if (BOILERPLATE_TOKEN_SET.has(token)) return true;
    if (
      token.startsWith('onetrust-') ||
      token.startsWith('cookiebot') ||
      token.startsWith('cybotcookiebot') ||
      token.includes('cookie-banner') ||
      token.includes('cookie-consent') ||
      token.includes('cookieconsent')
    ) {
      return true;
    }
  }
  return false;
}

function extractCodeLanguage(attrs) {
  if (!attrs) return '';
  const direct = attrs['data-lang'] || attrs['data-language'] || attrs.lang || '';
  if (direct) {
    return sanitizeLangHint(direct);
  }
  const cls = attrs.class || '';
  if (!cls) return '';
  const parts = cls.split(/\s+/);
  for (const part of parts) {
    const p = part.toLowerCase();
    if (p.startsWith('language-') && p.length > 9) return sanitizeLangHint(p.slice(9));
    if (p.startsWith('lang-') && p.length > 5) return sanitizeLangHint(p.slice(5));
    if (p.startsWith('highlight-source-') && p.length > 17) return sanitizeLangHint(p.slice(17));
    if (p.startsWith('hljs-') && p.length > 5 && p !== 'hljs-code') continue;
  }
  return '';
}

function sanitizeLangHint(raw) {
  let out = '';
  for (let i = 0; i < raw.length && out.length < 24; i++) {
    const c = raw.charCodeAt(i);
    if (
      (c >= 97 && c <= 122) ||
      (c >= 65 && c <= 90) ||
      (c >= 48 && c <= 57) ||
      c === 43 || // +
      c === 35 || // #
      c === 45 || // -
      c === 95 // _
    ) {
      out += raw[i].toLowerCase();
    } else {
      break;
    }
  }
  return out;
}

function resolveSafeUrl(rawHref, baseUrl) {
  if (!rawHref) return null;
  const trimmed = decodeEntities(rawHref).trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:')
  ) {
    return null;
  }
  try {
    const resolved = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Collapse horizontal whitespace linearly (O(n), zero regex backtracking).
 * @param {string} s
 * @returns {string}
 */
function collapseInlineWhitespace(s) {
  let out = '';
  let inWs = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 0xa0) {
      if (!inWs) {
        out += ' ';
        inWs = true;
      }
    } else {
      out += s[i];
      inWs = false;
    }
  }
  return out;
}

/**
 * Normalize final Markdown newlines in strictly O(n) linear time.
 * Trims trailing spaces on lines and collapses 3+ consecutive newlines into 2.
 * @param {string} md
 * @returns {string}
 */
export function normalizeMarkdown(md) {
  const lines = md.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  let blankRun = 0;
  let inFence = false;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmedStart = rawLine.trimStart();

    // Detect code fence open/close
    let tickCount = 0;
    while (tickCount < trimmedStart.length && trimmedStart.charCodeAt(tickCount) === 96) {
      tickCount++;
    }
    if (tickCount >= 3) {
      if (!inFence) {
        inFence = true;
        fenceLen = tickCount;
      } else if (tickCount >= fenceLen && trimmedStart.slice(tickCount).trim() === '') {
        inFence = false;
        fenceLen = 0;
      }
      out.push(rawLine.trimEnd());
      blankRun = 0;
      continue;
    }

    if (inFence) {
      out.push(rawLine);
      blankRun = 0;
      continue;
    }

    const line = rawLine.trimEnd();
    if (line.trim() === '') {
      blankRun++;
      if (blankRun <= 1 && out.length > 0) {
        out.push('');
      }
    } else {
      blankRun = 0;
      out.push(line);
    }
  }

  while (out.length > 0 && out[out.length - 1].trim() === '') {
    out.pop();
  }
  return out.join('\n');
}

function longestBacktickRun(text) {
  let max = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 96) {
      cur++;
      if (cur > max) max = cur;
    } else {
      cur = 0;
    }
  }
  return max;
}

function formatCodeFence(code, lang) {
  const cleaned = code.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/^\n+|\n+$/g, '');
  const fenceLen = Math.max(3, longestBacktickRun(cleaned) + 1);
  const fence = '`'.repeat(fenceLen);
  return `\n\n${fence}${lang || ''}\n${cleaned}\n${fence}\n\n`;
}

function formatInlineCode(code) {
  const single = collapseInlineWhitespace(code).trim();
  if (!single) return '';
  const tickLen = longestBacktickRun(single) + 1;
  const ticks = '`'.repeat(tickLen);
  const pad = single.startsWith('`') || single.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${single}${pad}${ticks}`;
}

function escapeTableCell(text) {
  return collapseInlineWhitespace(text).trim().replace(/\|/g, '\\|');
}

function renderTable(rows) {
  if (!rows || rows.length === 0) return '';
  let colCount = 0;
  for (const row of rows) {
    if (row.cells.length > colCount) colCount = row.cells.length;
  }
  if (colCount === 0) return '';

  const normalizeRow = (cells) => {
    const out = [];
    for (let c = 0; c < colCount; c++) {
      out.push(c < cells.length ? escapeTableCell(cells[c]) : '');
    }
    return `| ${out.join(' | ')} |`;
  };

  const sep = `| ${new Array(colCount).fill('---').join(' | ')} |`;
  const lines = [normalizeRow(rows[0].cells), sep];
  for (let r = 1; r < rows.length; r++) {
    lines.push(normalizeRow(rows[r].cells));
  }
  return `\n\n${lines.join('\n')}\n\n`;
}

/**
 * Extract structured metadata and raw discovered links from token stream.
 * @param {Array<object>} tokens
 * @param {string} [baseUrl]
 */
function extractMetadataAndLinks(tokens, baseUrl) {
  const metadata = {
    title: null,
    description: null,
    canonical: null,
    lang: null,
    author: null,
    publishedAt: null,
  };

  let ogTitle = null;
  let ogDesc = null;
  let twitterDesc = null;
  let firstH1 = null;
  let scriptCount = 0;
  let inTitle = false;
  let titleBuf = '';
  let inH1 = false;
  let h1Buf = '';
  const stripLinkStack = [];
  const discoveredLinks = [];
  const seenLinks = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'start') {
      const { tag, attrs, selfClosing } = tok;

      if (tag === 'script') scriptCount++;
      if (tag === 'html' && attrs.lang && !metadata.lang) {
        metadata.lang = decodeEntities(attrs.lang).trim() || null;
      }
      if (tag === 'title' && !selfClosing) {
        inTitle = true;
        titleBuf = '';
      }
      if (tag === 'h1' && !firstH1 && !selfClosing) {
        inH1 = true;
        h1Buf = '';
      }
      if (tag === 'meta') {
        const name = (attrs.name || '').toLowerCase().trim();
        const prop = (attrs.property || '').toLowerCase().trim();
        const httpEquiv = (attrs['http-equiv'] || '').toLowerCase().trim();
        const content = decodeEntities(attrs.content || '').trim();
        if (content) {
          if (name === 'description' && !metadata.description) metadata.description = content;
          else if (prop === 'og:description' && !ogDesc) ogDesc = content;
          else if (name === 'twitter:description' && !twitterDesc) twitterDesc = content;
          else if (prop === 'og:title' && !ogTitle) ogTitle = content;
          else if (name === 'author' && !metadata.author) metadata.author = content;
          else if (prop === 'article:author' && !metadata.author) metadata.author = content;
          else if (
            (prop === 'article:published_time' ||
              name === 'date' ||
              name === 'pubdate' ||
              name === 'publish-date' ||
              name === 'dc.date') &&
            !metadata.publishedAt
          ) {
            metadata.publishedAt = content;
          } else if (httpEquiv === 'content-language' && !metadata.lang) {
            metadata.lang = content;
          } else if (prop === 'og:locale' && !metadata.lang) {
            metadata.lang = content;
          }
        }
      }
      if (tag === 'link') {
        const rel = (attrs.rel || '').toLowerCase().split(/\s+/);
        if (rel.includes('canonical') && attrs.href && !metadata.canonical) {
          metadata.canonical = resolveSafeUrl(attrs.href, baseUrl);
        }
      }
      if (tag === 'time' && attrs.datetime && !metadata.publishedAt) {
        metadata.publishedAt = decodeEntities(attrs.datetime).trim() || null;
      }

      if (tag === 'a' && stripLinkStack.length === 0 && attrs.href) {
        const href = resolveSafeUrl(attrs.href, baseUrl);
        if (href && !seenLinks.has(href)) {
          seenLinks.add(href);
          discoveredLinks.push(href);
        }
      }

      if (!selfClosing && STRIP_LINK_TAGS.has(tag)) {
        stripLinkStack.push(tag);
      }
    } else if (tok.type === 'end') {
      const { tag } = tok;
      if (tag === 'title' && inTitle) {
        inTitle = false;
        const t = collapseInlineWhitespace(decodeEntities(titleBuf)).trim();
        if (t && !metadata.title) metadata.title = t;
      }
      if (tag === 'h1' && inH1) {
        inH1 = false;
        const h = collapseInlineWhitespace(decodeEntities(h1Buf)).trim();
        if (h && !firstH1) firstH1 = h;
      }
      const idx = stripLinkStack.lastIndexOf(tag);
      if (idx !== -1) {
        stripLinkStack.length = idx;
      }
    } else if (tok.type === 'text') {
      if (inTitle) titleBuf += tok.text;
      if (inH1) h1Buf += tok.text;
    }
  }

  metadata.title = metadata.title || ogTitle || firstH1 || null;
  metadata.description = metadata.description || ogDesc || twitterDesc || null;

  return { metadata, discoveredLinks, scriptCount };
}

/**
 * Slice tokens inside the first `<main>` or `<article>` element if present.
 * @param {Array<object>} tokens
 * @param {string} targetTag
 * @returns {Array<object> | null}
 */
function sliceFirstContainer(tokens, targetTag) {
  let startIdx = -1;
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'start' && tok.tag === targetTag && !tok.selfClosing) {
      if (startIdx === -1) {
        startIdx = i + 1;
        depth = 1;
      } else {
        depth++;
      }
    } else if (tok.type === 'end' && tok.tag === targetTag && startIdx !== -1) {
      depth--;
      if (depth === 0) {
        return tokens.slice(startIdx, i);
      }
    }
  }

  return startIdx !== -1 ? tokens.slice(startIdx) : null;
}

/**
 * Render a token slice into clean Markdown using a single-pass stack machine (O(n)).
 * @param {Array<object>} tokens
 * @param {string} [baseUrl]
 * @param {boolean} [inMainContainer=false]
 * @returns {string}
 */
function renderTokensToMarkdown(tokens, baseUrl, inMainContainer = false) {
  let out = '';
  const skipStack = [];
  const listStack = []; // { type: 'ul' | 'ol', index: number }
  const linkStack = []; // { href: string | null, startOutLen: number }
  const fmtStack = []; // { marker: string, startLen: number }
  let inPre = false;
  let preLang = '';
  let preBuf = '';
  let inInlineCode = false;
  let inlineCodeBuf = '';
  let blockquoteDepth = 0;
  let inHeaderOutsideContent = 0;
  let articleOrMainDepth = inMainContainer ? 1 : 0;
  let inHeading = 0;
  let headingBuf = '';
  let headingStartLen = 0;

  // Table state
  let tableDepth = 0;
  let currentTableRows = null;
  let currentRow = null;
  let inCell = false;
  let cellBuf = '';

  const appendText = (chunk) => {
    if (!chunk) return;
    if (inPre) {
      preBuf += chunk;
      return;
    }
    if (inInlineCode) {
      inlineCodeBuf += chunk;
      return;
    }
    if (inCell) {
      cellBuf += chunk;
      return;
    }
    if (inHeading > 0) {
      headingBuf += chunk;
      return;
    }
    out += chunk;
  };

  const ensureNewlines = (count) => {
    if (inCell || inPre || inInlineCode || inHeading > 0) return;
    let existing = 0;
    for (let k = out.length - 1; k >= 0 && out.charCodeAt(k) === 10; k--) {
      existing++;
    }
    if (out.length === 0) return;
    if (existing < count) {
      out += '\n'.repeat(count - existing);
    }
  };

  const bqPrefix = () => (blockquoteDepth > 0 ? `${'> '.repeat(blockquoteDepth)}` : '');

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    if (tok.type === 'text') {
      if (skipStack.length > 0 || inHeaderOutsideContent > 0) continue;
      if (inPre) {
        preBuf += decodeEntities(tok.text);
        continue;
      }
      if (inInlineCode) {
        inlineCodeBuf += decodeEntities(tok.text);
        continue;
      }
      const decoded = decodeEntities(tok.text);
      const collapsed = collapseInlineWhitespace(decoded);
      if (!collapsed) continue;

      if (inCell) {
        cellBuf += collapsed;
        continue;
      }
      if (inHeading > 0) {
        headingBuf += collapsed;
        continue;
      }

      if (collapsed === ' ' && (out.length === 0 || out.endsWith('\n') || out.endsWith(' '))) {
        continue;
      }
      if (blockquoteDepth > 0 && out.endsWith('\n')) {
        out += bqPrefix();
      }
      out += collapsed;
      continue;
    }

    if (tok.type === 'start') {
      const { tag, attrs, selfClosing } = tok;

      // Track nested skipped subtrees
      if (skipStack.length > 0) {
        if (!selfClosing && tag === skipStack[skipStack.length - 1]) {
          skipStack.push(tag);
        }
        continue;
      }

      if (tag === 'main' || tag === 'article') {
        articleOrMainDepth++;
      }

      // Skip <header> only when it's site chrome outside <main>/<article>
      if (tag === 'header' && articleOrMainDepth === 0 && !selfClosing) {
        inHeaderOutsideContent++;
        skipStack.push(tag);
        continue;
      }

      if (STRIP_CONTENT_TAGS.has(tag) || hasBoilerplateToken(tag, attrs)) {
        if (!selfClosing) {
          skipStack.push(tag);
        }
        continue;
      }

      if (tag === 'pre') {
        inPre = true;
        preBuf = '';
        preLang = extractCodeLanguage(attrs);
        continue;
      }

      if (tag === 'code') {
        if (inPre) {
          if (!preLang) preLang = extractCodeLanguage(attrs);
        } else {
          inInlineCode = true;
          inlineCodeBuf = '';
        }
        continue;
      }

      if (inPre || inInlineCode) continue;

      if (tag === 'table') {
        if (tableDepth === 0) {
          currentTableRows = [];
        }
        tableDepth++;
        continue;
      }
      if (tableDepth === 1) {
        if (tag === 'tr') {
          currentRow = { cells: [] };
          continue;
        }
        if (tag === 'th' || tag === 'td') {
          inCell = true;
          cellBuf = '';
          continue;
        }
      }

      if (HEADING_TAGS.has(tag) && !inCell) {
        inHeading = HEADING_TAGS.get(tag);
        headingBuf = '';
        headingStartLen = out.length;
        continue;
      }

      if (tag === 'br') {
        appendText(inCell ? ' ' : '\n' + (blockquoteDepth > 0 ? bqPrefix() : ''));
        continue;
      }
      if (tag === 'hr') {
        ensureNewlines(2);
        appendText(`${bqPrefix()}---\n\n`);
        continue;
      }
      if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'figure' || tag === 'figcaption') {
        if (!inCell && tag === 'p') ensureNewlines(2);
        else if (!inCell && BLOCK_TAGS.has(tag)) ensureNewlines(1);
        continue;
      }
      if (tag === 'blockquote') {
        ensureNewlines(2);
        blockquoteDepth++;
        out += bqPrefix();
        continue;
      }
      if (tag === 'ul' || tag === 'ol') {
        ensureNewlines(listStack.length === 0 ? 2 : 1);
        listStack.push({ type: tag, index: 1 });
        continue;
      }
      if (tag === 'li') {
        ensureNewlines(1);
        const top = listStack[listStack.length - 1];
        const indent = '  '.repeat(Math.max(0, listStack.length - 1));
        const marker = top && top.type === 'ol' ? `${top.index++}. ` : '- ';
        out += `${bqPrefix()}${indent}${marker}`;
        continue;
      }
      if (tag === 'strong' || tag === 'b') {
        const marker = '**';
        fmtStack.push({ tag, marker, startLen: inCell ? cellBuf.length : inHeading > 0 ? headingBuf.length : out.length });
        appendText(marker);
        continue;
      }
      if (tag === 'em' || tag === 'i') {
        const marker = '*';
        fmtStack.push({ tag, marker, startLen: inCell ? cellBuf.length : inHeading > 0 ? headingBuf.length : out.length });
        appendText(marker);
        continue;
      }
      if (tag === 'del' || tag === 's' || tag === 'strike') {
        const marker = '~~';
        fmtStack.push({ tag, marker, startLen: inCell ? cellBuf.length : inHeading > 0 ? headingBuf.length : out.length });
        appendText(marker);
        continue;
      }
      if (tag === 'a') {
        const href = resolveSafeUrl(attrs.href, baseUrl);
        if (inCell) {
          linkStack.push({ href, mode: 'cell', startLen: cellBuf.length });
        } else if (inHeading > 0) {
          linkStack.push({ href, mode: 'heading', startLen: headingBuf.length });
        } else {
          linkStack.push({ href, mode: 'out', startLen: out.length });
        }
        continue;
      }
      if (tag === 'img') {
        const alt = collapseInlineWhitespace(decodeEntities(attrs.alt || '')).trim();
        const src = resolveSafeUrl(attrs.src || attrs['data-src'], baseUrl);
        if (src && alt) {
          appendText(`![${alt}](${src})`);
        }
        continue;
      }
      continue;
    }

    if (tok.type === 'end') {
      const { tag } = tok;

      if (skipStack.length > 0) {
        if (tag === skipStack[skipStack.length - 1]) {
          skipStack.pop();
          if (tag === 'header' && inHeaderOutsideContent > 0 && skipStack.length === 0) {
            inHeaderOutsideContent = Math.max(0, inHeaderOutsideContent - 1);
          }
        }
        continue;
      }

      if ((tag === 'main' || tag === 'article') && articleOrMainDepth > 0) {
        articleOrMainDepth--;
      }

      if (tag === 'code') {
        if (inPre) {
          continue;
        }
        if (inInlineCode) {
          inInlineCode = false;
          appendText(formatInlineCode(inlineCodeBuf));
          inlineCodeBuf = '';
        }
        continue;
      }
      if (tag === 'pre' && inPre) {
        inPre = false;
        const fence = formatCodeFence(preBuf, preLang);
        preBuf = '';
        preLang = '';
        if (inCell) {
          cellBuf += ` ${collapseInlineWhitespace(fence)} `;
        } else {
          ensureNewlines(2);
          out += fence;
        }
        continue;
      }

      if (inPre || inInlineCode) continue;

      if (tableDepth > 0) {
        if ((tag === 'th' || tag === 'td') && inCell && tableDepth === 1) {
          inCell = false;
          if (currentRow) currentRow.cells.push(cellBuf.trim());
          cellBuf = '';
          continue;
        }
        if (tag === 'tr' && currentRow && tableDepth === 1) {
          if (currentRow.cells.length > 0 && currentTableRows) {
            currentTableRows.push(currentRow);
          }
          currentRow = null;
          continue;
        }
        if (tag === 'table') {
          tableDepth--;
          if (tableDepth === 0 && currentTableRows) {
            const mdTable = renderTable(currentTableRows);
            currentTableRows = null;
            currentRow = null;
            inCell = false;
            ensureNewlines(2);
            out += mdTable;
          }
          continue;
        }
      }

      if (inHeading > 0 && HEADING_TAGS.get(tag) === inHeading) {
        const level = inHeading;
        inHeading = 0;
        let text = collapseInlineWhitespace(headingBuf).trim();
        headingBuf = '';
        // Strip trailing anchor symbols like ¶ or #
        while (text.endsWith('¶') || text.endsWith('#')) {
          text = text.slice(0, -1).trimEnd();
        }
        if (text) {
          out = out.slice(0, headingStartLen);
          ensureNewlines(2);
          out += `${bqPrefix()}${'#'.repeat(level)} ${text}\n\n`;
        }
        continue;
      }

      if (tag === 'a' && linkStack.length > 0) {
        const entry = linkStack.pop();
        if (entry.href) {
          if (entry.mode === 'cell') {
            const label = cellBuf.slice(entry.startLen).trim();
            if (label) {
              cellBuf = `${cellBuf.slice(0, entry.startLen)}[${label}](${entry.href})`;
            }
          } else if (entry.mode === 'heading') {
            const label = headingBuf.slice(entry.startLen).trim();
            if (label && label !== '#') {
              headingBuf = `${headingBuf.slice(0, entry.startLen)}${label}`;
            } else {
              headingBuf = headingBuf.slice(0, entry.startLen);
            }
          } else {
            const label = out.slice(entry.startLen).trim();
            if (label && label !== '#') {
              const leadingSpace = out.slice(entry.startLen).startsWith(' ') ? ' ' : '';
              out = `${out.slice(0, entry.startLen)}${leadingSpace}[${label}](${entry.href})`;
            }
          }
        }
        continue;
      }

      if (tag === 'strong' || tag === 'b' || tag === 'em' || tag === 'i' || tag === 'del' || tag === 's' || tag === 'strike') {
        const matchIdx = findLastFmtIndex(fmtStack, tag);
        if (matchIdx !== -1) {
          const entry = fmtStack.splice(matchIdx, 1)[0];
          const target = inCell ? cellBuf : inHeading > 0 ? headingBuf : out;
          const inner = target.slice(entry.startLen + entry.marker.length).trim();
          const formatted = inner ? `${entry.marker}${inner}${entry.marker}` : '';
          const updated = target.slice(0, entry.startLen) + formatted;
          if (inCell) cellBuf = updated;
          else if (inHeading > 0) headingBuf = updated;
          else out = updated;
        }
        continue;
      }

      if (tag === 'blockquote' && blockquoteDepth > 0) {
        blockquoteDepth--;
        ensureNewlines(2);
        continue;
      }
      if (tag === 'ul' || tag === 'ol') {
        if (listStack.length > 0) listStack.pop();
        ensureNewlines(listStack.length === 0 ? 2 : 1);
        continue;
      }
      if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'figcaption') {
        if (!inCell && tag === 'p') ensureNewlines(2);
        else if (!inCell) ensureNewlines(1);
      }
    }
  }

  return normalizeMarkdown(out);
}

function findLastFmtIndex(stack, tag) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].tag === tag) return i;
  }
  return -1;
}

/**
 * Count words in text with a single O(n) scan.
 * @param {string} text
 * @returns {number}
 */
export function countWords(text) {
  if (!text) return 0;
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const isSpace = c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
    if (!isSpace) {
      if (!inWord) {
        words++;
        inWord = true;
      }
    } else {
      inWord = false;
    }
  }
  return words;
}

/**
 * Compute SHA-256 hex digest of normalized content.
 * @param {string} text
 * @returns {string}
 */
export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text || '', 'utf8').digest('hex');
}

/**
 * Detect Cloudflare/WAF 200 challenge pages and JS-only empty SPA shells.
 *
 * @param {object} params
 * @param {string} params.html
 * @param {string} params.markdown
 * @param {number} params.httpStatus
 * @param {Record<string, any>} [params.headers]
 * @param {number} [params.scriptCount]
 * @returns {'challenge_blocked' | 'spa_empty' | null}
 */
export function detectChallengeOrSpa({ html, markdown, httpStatus, headers = {}, scriptCount = 0 }) {
  const h = String(html || '').slice(0, 64_000).toLowerCase();
  const cfMitigated = String(headers?.['cf-mitigated'] || '').toLowerCase();
  const vercelMitigated = String(headers?.['x-vercel-mitigated'] || '').toLowerCase();
  const awsWafAction = String(headers?.['x-amzn-waf-action'] || '').toLowerCase();
  const serverHeader = String(headers?.server || '').toLowerCase();

  if (cfMitigated === 'challenge') return 'challenge_blocked';
  if (vercelMitigated === 'challenge') return 'challenge_blocked';
  if (awsWafAction === 'challenge' || awsWafAction === 'captcha') return 'challenge_blocked';

  const hasCloudflareChallenge =
    h.includes('just a moment...') ||
    h.includes('cf-browser-verification') ||
    h.includes('__cf_chl_opt') ||
    h.includes('__cf_chl_tk') ||
    h.includes('/cdn-cgi/challenge-platform/') ||
    h.includes('challenges.cloudflare.com/turnstile') ||
    h.includes('attention required! | cloudflare') ||
    h.includes('enable javascript and cookies to continue');

  if (hasCloudflareChallenge && (httpStatus === 403 || httpStatus === 503 || httpStatus === 200 || serverHeader.includes('cloudflare'))) {
    return 'challenge_blocked';
  }

  const hasVercelCheckpoint =
    h.includes('vercel security checkpoint') ||
    h.includes('__vercel_challenge') ||
    (h.includes("we're verifying your browser") && (h.includes('vercel') || httpStatus === 429 || httpStatus === 403));

  if (hasVercelCheckpoint) return 'challenge_blocked';

  const hasAwsWaf =
    h.includes('awswafintegration') ||
    h.includes('aws-waf-token') ||
    h.includes('window.gokuprops') ||
    (h.includes('challenge.js') && h.includes('awswaf'));

  if (hasAwsWaf) return 'challenge_blocked';

  const hasOtherWaf =
    (h.includes('datadome') && h.includes('captcha-delivery.com')) ||
    (h.includes('perimeterx') && h.includes('px-captcha')) ||
    (h.includes('incapsula') && h.includes('_incapsula_resource')) ||
    (h.includes('sucuri website firewall') && httpStatus >= 400);

  if (hasOtherWaf) return 'challenge_blocked';

  const wordCount = countWords(markdown);
  const looksLikeSpaRoot =
    h.includes('id="root"') ||
    h.includes("id='root'") ||
    h.includes('id="__next"') ||
    h.includes("id='__next'") ||
    h.includes('id="app"') ||
    h.includes("id='app'") ||
    h.includes('id="__nuxt"') ||
    h.includes("id='__nuxt'") ||
    h.includes('id="svelte"') ||
    h.includes('you need to enable javascript to run this app') ||
    h.includes('please enable javascript to continue') ||
    h.includes('javascript is required to view this page');

  if (wordCount < 25 && scriptCount >= 1 && looksLikeSpaRoot) {
    return 'spa_empty';
  }

  return null;
}

/**
 * Serialize page metadata as compact YAML frontmatter.
 * @param {Record<string, any>} metadata
 * @returns {string}
 */
export function buildFrontmatter(metadata) {
  const esc = (v) => JSON.stringify(String(v));
  const lines = ['---'];
  if (metadata.title) lines.push(`title: ${esc(metadata.title)}`);
  if (metadata.description) lines.push(`description: ${esc(metadata.description)}`);
  if (metadata.canonical) lines.push(`canonical: ${esc(metadata.canonical)}`);
  if (metadata.lang) lines.push(`lang: ${esc(metadata.lang)}`);
  if (metadata.author) lines.push(`author: ${esc(metadata.author)}`);
  if (metadata.publishedAt) lines.push(`publishedAt: ${esc(metadata.publishedAt)}`);
  lines.push(`wordCount: ${metadata.wordCount ?? 0}`);
  lines.push(`tokenEstimate: ${metadata.tokenEstimate ?? 0}`);
  lines.push('---');
  return lines.join('\n');
}

/**
 * Convert an HTML document to clean Markdown, metadata, discovered links,
 * SHA-256 content hash, and challenge/SPA classification in strictly O(n) time.
 *
 * @param {string} html
 * @param {object} [options]
 * @param {string} [options.baseUrl]
 * @param {number} [options.httpStatus=200]
 * @param {Record<string, any>} [options.headers]
 * @param {boolean} [options.includeFrontmatter=true]
 */
export function htmlToMarkdown(html, options = {}) {
  const tokens = tokenizeHtml(html);
  const { metadata: baseMeta, discoveredLinks, scriptCount } = extractMetadataAndLinks(
    tokens,
    options.baseUrl,
  );

  // Prefer <main>, then <article>, falling back to full document body if container is empty/tiny
  // Pass inMainContainer=true so <header> inside <main>/<article> (title/subtitle/author) is preserved!
  let markdown = '';
  const mainTokens = sliceFirstContainer(tokens, 'main');
  if (mainTokens) {
    markdown = renderTokensToMarkdown(mainTokens, options.baseUrl, true);
  }
  if (countWords(markdown) < 12) {
    const articleTokens = sliceFirstContainer(tokens, 'article');
    if (articleTokens) {
      const articleMd = renderTokensToMarkdown(articleTokens, options.baseUrl, true);
      if (countWords(articleMd) > countWords(markdown)) {
        markdown = articleMd;
      }
    }
  }
  if (countWords(markdown) < 12) {
    const fullMd = renderTokensToMarkdown(tokens, options.baseUrl, false);
    if (countWords(fullMd) > countWords(markdown)) {
      markdown = fullMd;
    }
  }

  const wordCount = countWords(markdown);
  const tokenEstimate = markdown.length === 0 ? 0 : Math.ceil(markdown.length / 4);
  const metadata = {
    ...baseMeta,
    wordCount,
    tokenEstimate,
  };

  const blockReason = detectChallengeOrSpa({
    html,
    markdown,
    httpStatus: options.httpStatus ?? 200,
    headers: options.headers,
    scriptCount,
  });

  const contentHash = markdown ? sha256Hex(markdown) : null;
  const frontmatter = options.includeFrontmatter === false ? null : buildFrontmatter(metadata);

  return {
    markdown,
    metadata,
    frontmatter,
    contentHash,
    discoveredLinks,
    blockReason,
  };
}
