import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { crawlSingleUrl, crawlSite, fetchLlmsTxtForSite } from '../crawler.js';
import { BillingQueue } from '../billing.js';
import { PPE_PAGE_CRAWLED_EVENT } from '../actor/runner.js';
import { CrawlerError, PaymentRequiredError } from '../errors.js';

export const SERVER_NAME = 'fast-markdown-crawler';
export const SERVER_VERSION = '1.0.0';
export const DEFAULT_MCP_MAX_PAGES_CAP = 100;
export const LLMS_BYTES_PER_EVENT = 16_384;
export const MAX_LLMS_BILLABLE_EVENTS = 256;

function computeLlmsEvents(result, includeFullText) {
  const foundAny = result.llmsTxt.found || result.llmsFullTxt.found;
  if (!foundAny) return 0;
  if (!includeFullText) return 1;
  const txtBytes = result.llmsTxt.content ? Buffer.byteLength(result.llmsTxt.content, 'utf8') : 0;
  const fullBytes = result.llmsFullTxt.content ? Buffer.byteLength(result.llmsFullTxt.content, 'utf8') : 0;
  const totalBytes = txtBytes + fullBytes;
  return Math.max(1, Math.min(MAX_LLMS_BILLABLE_EVENTS, Math.ceil(totalBytes / LLMS_BYTES_PER_EVENT)));
}

function makeFreeTierError() {
  return new CrawlerError(
    'Shared free-tier hourly crawl budget exhausted. Try again later or configure billing.',
    'FREE_TIER_LIMIT_REACHED',
    429,
  );
}

/**
 * Create and configure the Streamable HTTP MCP server exposing:
 *  - `crawl_url_to_markdown`
 *  - `crawl_site_to_markdown`
 *  - `fetch_llms_txt`
 *
 * All billable calls run through a serialized `BillingQueue` with `requestId`
 * and globally unique per-invocation UUID nonce + `${idx}` `idempotencyKey`.
 * When `freeTierBudget` is provided (unbilled/unauthenticated mode), every tool
 * enforces the shared hourly free-tier cap proportionally.
 *
 * @param {object} [options]
 * @param {string} [options.requestId]
 * @param {AbortSignal} [options.signal]
 * @param {() => Promise<void> | void} [options.acquireSlot]
 * @param {() => void} [options.releaseSlot]
 * @param {number} [options.maxPagesCap=100]
 * @param {{ remaining: () => number, consume: (count?: number) => boolean } | null} [options.freeTierBudget]
 * @param {(ctx: { eventName: string, count: number, requestId?: string, idempotencyKey: string }) => Promise<{ eventChargeLimitReached?: boolean, chargedCount?: number } | void>} [options.onCharge]
 * @param {object} [options.crawlOptions]
 */
export function createMcpServer(options = {}) {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  const crawlOptions = options.crawlOptions || {};
  const requestId = options.requestId;
  const keyPrefix = `${requestId || 'mcp'}:${crypto.randomUUID()}`;
  const maxPagesCap = Math.max(1, Number(options.maxPagesCap) || DEFAULT_MCP_MAX_PAGES_CAP);
  const freeTierBudget = options.freeTierBudget || null;
  let callCounter = 0;

  server.registerTool(
    'crawl_url_to_markdown',
    {
      title: 'Crawl Single URL to Clean Markdown',
      description:
        'Fetch a single web page over HTTP (zero browser bloat, 256 MB RAM, SSRF-hardened) and convert it to clean LLM/RAG-ready Markdown with YAML metadata frontmatter, SHA-256 content hash, optional overlapping ragChunks, and WAF/SPA shell detection. Free on challenge_blocked, spa_empty, empty, blocked, and error outcomes.',
      inputSchema: {
        url: z.string().min(1).max(2048).describe('Target HTTP(S) URL to convert to Markdown.'),
        includeFrontmatter: z
          .boolean()
          .optional()
          .describe('Include YAML frontmatter metadata string (default true).'),
        includeRagChunks: z
          .boolean()
          .optional()
          .describe('Split Markdown into heading-aware overlapping ragChunks (default false).'),
        chunkChars: z
          .number()
          .int()
          .min(200)
          .max(16000)
          .optional()
          .describe('Maximum characters per RAG chunk (default 1500).'),
        overlapChars: z
          .number()
          .int()
          .min(0)
          .max(4000)
          .optional()
          .describe('Overlap characters between adjacent chunks (default 200).'),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(8000)
          .optional()
          .describe('HTTP request timeout in ms (1000–8000).'),
      },
    },
    async (args) => {
      const callSeq = ++callCounter;
      const billing = new BillingQueue({
        onCharge: options.onCharge,
        requestId,
        keyPrefix,
      });

      try {
        if (freeTierBudget && freeTierBudget.remaining() <= 0) {
          throw makeFreeTierError();
        }

        const { record } = await crawlSingleUrl(args.url, {
          ...crawlOptions,
          includeFrontmatter: args.includeFrontmatter,
          includeRagChunks: args.includeRagChunks,
          chunkChars: args.chunkChars,
          overlapChars: args.overlapChars,
          timeoutMs: args.timeoutMs,
          signal: options.signal,
          acquireSlot: options.acquireSlot,
          releaseSlot: options.releaseSlot,
        });

        if (options.signal?.aborted) {
          throw new CrawlerError('Request aborted before billing.', 'ABORTED', 499);
        }

        if (record.status === 'ok') {
          if (freeTierBudget && !freeTierBudget.consume(1)) {
            throw makeFreeTierError();
          }
          if (billing.onCharge) {
            const hashSuffix = record.contentHash ? record.contentHash.slice(0, 12) : 'nohash';
            const chargeRes = await billing.charge({
              eventName: PPE_PAGE_CRAWLED_EVENT,
              count: 1,
              idempotencyKey: `${keyPrefix}:mcp:${callSeq}:0:${hashSuffix}`,
            });
            if (!chargeRes.allowed) {
              throw new PaymentRequiredError(
                'Apify Actor charge limit reached. Increase maxTotalChargeUsd to continue crawling.',
              );
            }
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...record,
                  chargedEvents: billing.chargedEvents,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'crawl_site_to_markdown',
    {
      title: 'Crawl Documentation or Marketing Site to Markdown',
      description:
        'Crawl a docs site, blog, or marketing site using fast HTTP-first fetching with automatic /llms.txt, /llms-full.txt (HEAD probe), and /sitemap.xml discovery, glob filtering, clean O(n) HTML-to-Markdown conversion, metadata frontmatter, SHA-256 content hashes, and optional RAG chunks. Free on challenge_blocked, spa_empty, empty, blocked, and error outcomes.',
      inputSchema: {
        startUrls: z
          .array(z.string().min(1).max(2048))
          .min(1)
          .max(25)
          .describe('Starting HTTP(S) URLs (e.g. ["https://hono.dev/docs"]).'),
        maxPages: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(`Maximum pages to crawl (default 10, max ${maxPagesCap}).`),
        maxDepth: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe('Maximum link depth from startUrls (default 2).'),
        sameOriginOnly: z
          .boolean()
          .optional()
          .describe('Restrict discovered URLs to the same origin (default true).'),
        useSitemap: z
          .boolean()
          .optional()
          .describe('Auto-discover URLs from /sitemap.xml (default true).'),
        useLlmsTxt: z
          .boolean()
          .optional()
          .describe('Auto-discover URLs from /llms.txt & HEAD-probe /llms-full.txt (default true).'),
        includeGlobs: z
          .array(z.string().min(1).max(512))
          .max(50)
          .optional()
          .describe('Optional glob patterns URLs must match.'),
        excludeGlobs: z
          .array(z.string().min(1).max(512))
          .max(50)
          .optional()
          .describe('Optional glob patterns to exclude.'),
        includeFrontmatter: z
          .boolean()
          .optional()
          .describe('Include YAML frontmatter metadata (default true).'),
        includeRagChunks: z
          .boolean()
          .optional()
          .describe('Split Markdown into overlapping ragChunks (default false).'),
        chunkChars: z.number().int().min(200).max(16000).optional(),
        overlapChars: z.number().int().min(0).max(4000).optional(),
        maxConcurrency: z.number().int().min(1).max(8).optional(),
        timeoutMs: z.number().int().min(1000).max(8000).optional(),
      },
    },
    async (args) => {
      const callSeq = ++callCounter;
      const billing = new BillingQueue({
        onCharge: options.onCharge,
        requestId,
        keyPrefix,
      });
      let freeTierExhausted = false;

      try {
        if (freeTierBudget && freeTierBudget.remaining() <= 0) {
          throw makeFreeTierError();
        }

        const outcome = await crawlSite(args.startUrls, {
          ...crawlOptions,
          maxPages: args.maxPages ?? 10,
          maxPagesCap,
          maxDepth: args.maxDepth,
          sameOriginOnly: args.sameOriginOnly,
          useSitemap: args.useSitemap,
          useLlmsTxt: args.useLlmsTxt,
          includeGlobs: args.includeGlobs,
          excludeGlobs: args.excludeGlobs,
          includeFrontmatter: args.includeFrontmatter,
          includeRagChunks: args.includeRagChunks,
          chunkChars: args.chunkChars,
          overlapChars: args.overlapChars,
          maxConcurrency: args.maxConcurrency,
          timeoutMs: args.timeoutMs,
          signal: options.signal,
          acquireSlot: options.acquireSlot,
          releaseSlot: options.releaseSlot,
          collectRecords: true,
          onResult: async (record, idx) => {
            if (options.signal?.aborted) {
              return { keep: false, stop: true };
            }
            if (record.status !== 'ok') {
              return { keep: !billing.chargeLimitReached && !freeTierExhausted, stop: billing.chargeLimitReached || freeTierExhausted };
            }
            if (freeTierBudget && !freeTierBudget.consume(1)) {
              freeTierExhausted = true;
              return { keep: false, stop: true };
            }
            if (!billing.onCharge) {
              return { keep: true, stop: false };
            }
            const hashSuffix = record.contentHash ? record.contentHash.slice(0, 12) : 'nohash';
            const decision = await billing.charge({
              eventName: PPE_PAGE_CRAWLED_EVENT,
              count: 1,
              idempotencyKey: `${keyPrefix}:mcp:${callSeq}:${idx}:${hashSuffix}`,
            });
            return { keep: decision.allowed, stop: decision.stop };
          },
        });

        if (freeTierExhausted && outcome.records.length === 0) {
          throw makeFreeTierError();
        }

        if (
          billing.chargeLimitReached &&
          billing.chargedEvents === 0 &&
          billing.droppedUncharged > 0
        ) {
          throw new PaymentRequiredError(
            'Apify Actor charge limit reached. Increase maxTotalChargeUsd to continue crawling.',
          );
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  summary: outcome.summary,
                  pages: outcome.records,
                  chargedEvents: billing.chargedEvents,
                  droppedUncharged: billing.droppedUncharged,
                  chargeLimitReached: billing.chargeLimitReached,
                  freeTierExhausted: freeTierExhausted || undefined,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    'fetch_llms_txt',
    {
      title: 'Fetch /llms.txt and Probe/Fetch /llms-full.txt',
      description:
        'Fetch and parse a site’s /llms.txt index (returning curated links and content) and HEAD-probe (or optionally fetch full body of) /llms-full.txt. Metered proportionally to returned bytes when includeFullText is true (1 page-crawled event per 16 KB, min 1 when found). Free if neither file exists.',
      inputSchema: {
        url: z
          .string()
          .min(1)
          .max(2048)
          .describe('Site URL or origin (e.g. "https://docs.apify.com").'),
        includeFullText: z
          .boolean()
          .optional()
          .describe('Download & return full text of /llms.txt and /llms-full.txt (metered at 1 page-crawled event per 16 KB; default false uses HEAD probe for /llms-full.txt).'),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(8000)
          .optional()
          .describe('HTTP request timeout in ms (1000–8000).'),
      },
    },
    async (args) => {
      const callSeq = ++callCounter;
      const billing = new BillingQueue({
        onCharge: options.onCharge,
        requestId,
        keyPrefix,
      });

      try {
        const wantsFullText = args.includeFullText === true;
        if (freeTierBudget) {
          const minRequired = wantsFullText ? 2 : 1;
          if (freeTierBudget.remaining() < minRequired) {
            throw makeFreeTierError();
          }
        }

        // fetchLlmsTxtForSite acquires/releases semaphore slots internally for each fetch
        const result = await fetchLlmsTxtForSite(args.url, {
          ...crawlOptions,
          includeFullText: wantsFullText,
          timeoutMs: args.timeoutMs,
          signal: options.signal,
          acquireSlot: options.acquireSlot,
          releaseSlot: options.releaseSlot,
        });

        if (options.signal?.aborted) {
          throw new CrawlerError('Request aborted before billing.', 'ABORTED', 499);
        }

        const eventsToCharge = computeLlmsEvents(result, args.includeFullText === true);
        if (eventsToCharge > 0) {
          if (freeTierBudget && !freeTierBudget.consume(eventsToCharge)) {
            throw makeFreeTierError();
          }
          if (billing.onCharge) {
            const chargeRes = await billing.charge({
              eventName: PPE_PAGE_CRAWLED_EVENT,
              count: eventsToCharge,
              idempotencyKey: `${keyPrefix}:mcp:${callSeq}:0:llms_txt:${eventsToCharge}`,
            });
            if (!chargeRes.allowed || chargeRes.chargedCount < eventsToCharge) {
              throw new PaymentRequiredError(
                'Apify Actor charge limit reached for full llms.txt payload. Increase maxTotalChargeUsd or omit includeFullText.',
              );
            }
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ...result,
                  meteredEvents: eventsToCharge,
                  chargedEvents: billing.chargedEvents,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  return server;
}

function formatToolError(err) {
  const payload =
    err instanceof CrawlerError
      ? err.toJSON()
      : {
          error: {
            code: 'INTERNAL_ERROR',
            status: 500,
            message: err?.message || String(err),
          },
        };

  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}
