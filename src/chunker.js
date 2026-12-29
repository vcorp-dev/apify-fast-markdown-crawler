import { sha256Hex } from './html-to-markdown.js';

export const DEFAULT_CHUNK_CHARS = 1500;
export const MIN_CHUNK_CHARS = 200;
export const MAX_CHUNK_CHARS = 16000;
export const DEFAULT_OVERLAP_CHARS = 200;
export const MAX_OVERLAP_CHARS = 4000;

/**
 * Clamp RAG chunking parameters into safe bounds.
 * @param {object} [opts]
 * @param {number} [opts.chunkChars]
 * @param {number} [opts.overlapChars]
 */
export function normalizeChunkOptions(opts = {}) {
  const rawChunk = Number(opts.chunkChars);
  const chunkChars = Number.isFinite(rawChunk)
    ? Math.min(MAX_CHUNK_CHARS, Math.max(MIN_CHUNK_CHARS, Math.floor(rawChunk)))
    : DEFAULT_CHUNK_CHARS;

  const rawOverlap = Number(opts.overlapChars);
  const overlapMax = Math.min(MAX_OVERLAP_CHARS, chunkChars - 1);
  const overlapChars = Number.isFinite(rawOverlap)
    ? Math.min(overlapMax, Math.max(0, Math.floor(rawOverlap)))
    : Math.min(DEFAULT_OVERLAP_CHARS, overlapMax);

  return { chunkChars, overlapChars };
}

/**
 * Parse Markdown into heading-scoped sections without splitting fenced code blocks.
 * @param {string} markdown
 * @returns {Array<{ heading: string | null, content: string }>}
 */
function splitByHeadings(markdown) {
  const lines = markdown.split('\n');
  const sections = [];
  let currentHeading = null;
  let buffer = [];
  let inFence = false;
  let fenceLen = 0;

  const flush = () => {
    const content = buffer.join('\n').trim();
    if (content) {
      sections.push({ heading: currentHeading, content });
    }
    buffer = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedStart = line.trimStart();

    let ticks = 0;
    while (ticks < trimmedStart.length && trimmedStart.charCodeAt(ticks) === 96) {
      ticks++;
    }
    if (ticks >= 3) {
      if (!inFence) {
        inFence = true;
        fenceLen = ticks;
      } else if (ticks >= fenceLen && trimmedStart.slice(ticks).trim() === '') {
        inFence = false;
        fenceLen = 0;
      }
      buffer.push(line);
      continue;
    }

    if (!inFence && line.startsWith('#')) {
      let hashes = 0;
      while (hashes < line.length && hashes <= 6 && line.charCodeAt(hashes) === 35) {
        hashes++;
      }
      if (hashes >= 1 && hashes <= 6 && line.charCodeAt(hashes) === 32) {
        flush();
        currentHeading = line.slice(hashes + 1).trim() || null;
        buffer.push(line);
        continue;
      }
    }

    buffer.push(line);
  }

  flush();
  return sections;
}

/**
 * Split a section text into overlapping chunks preferring paragraph/line/space boundaries.
 * @param {string} text
 * @param {number} chunkChars
 * @param {number} overlapChars
 * @returns {string[]}
 */
function splitWithOverlap(text, chunkChars, overlapChars) {
  if (text.length <= chunkChars) return [text];

  const chunks = [];
  let start = 0;
  const len = text.length;

  while (start < len) {
    let end = Math.min(len, start + chunkChars);
    if (end < len) {
      // Prefer breaking on paragraph, then newline, then space (within last 35% of window)
      const minBreak = start + Math.floor(chunkChars * 0.65);
      const paraBreak = text.lastIndexOf('\n\n', end);
      if (paraBreak >= minBreak) {
        end = paraBreak;
      } else {
        const lineBreak = text.lastIndexOf('\n', end);
        if (lineBreak >= minBreak) {
          end = lineBreak;
        } else {
          const spaceBreak = text.lastIndexOf(' ', end);
          if (spaceBreak >= minBreak) {
            end = spaceBreak;
          }
        }
      }
    }

    const slice = text.slice(start, end).trim();
    if (slice) {
      chunks.push(slice);
    }

    if (end >= len) break;
    const nextStart = end - overlapChars;
    start = nextStart > start ? nextStart : end;
    while (start < len && (text.charCodeAt(start) === 32 || text.charCodeAt(start) === 10)) {
      start++;
    }
  }

  return chunks;
}

/**
 * Build heading-aware overlapping RAG chunks ready for vector DBs / OpenAI / Anthropic embeddings.
 *
 * @param {string} markdown
 * @param {object} [options]
 * @param {number} [options.chunkChars=1500]
 * @param {number} [options.overlapChars=200]
 * @returns {Array<{ index: number, heading: string | null, text: string, charCount: number, tokenEstimate: number, hash: string }>}
 */
export function chunkMarkdownForRag(markdown, options = {}) {
  const input = String(markdown || '').trim();
  if (!input) return [];

  const { chunkChars, overlapChars } = normalizeChunkOptions(options);
  const sections = splitByHeadings(input);
  const rawChunks = [];

  for (const section of sections) {
    const pieces = splitWithOverlap(section.content, chunkChars, overlapChars);
    for (const piece of pieces) {
      rawChunks.push({ heading: section.heading, text: piece });
    }
  }

  // Merge consecutive tiny chunks under the same heading to avoid fragment noise
  const merged = [];
  for (const item of rawChunks) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.heading === item.heading &&
      prev.text.length + 2 + item.text.length <= chunkChars
    ) {
      prev.text = `${prev.text}\n\n${item.text}`;
    } else if (
      prev &&
      prev.text.length < Math.min(200, Math.floor(chunkChars * 0.2)) &&
      prev.text.length + 2 + item.text.length <= chunkChars
    ) {
      prev.text = `${prev.text}\n\n${item.text}`;
      prev.heading = prev.heading || item.heading;
    } else {
      merged.push({ ...item });
    }
  }

  return merged.map((chunk, index) => ({
    index,
    heading: chunk.heading,
    text: chunk.text,
    charCount: chunk.text.length,
    tokenEstimate: Math.ceil(chunk.text.length / 4),
    hash: sha256Hex(chunk.text),
  }));
}
