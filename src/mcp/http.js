#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from './server.js';
import { crawlSite } from '../crawler.js';
import { BillingQueue, ConcurrencySemaphore } from '../billing.js';
import { PPE_PAGE_CRAWLED_EVENT } from '../actor/runner.js';
import {
  CrawlerError,
  PayloadTooLargeError,
  PaymentRequiredError,
  UnauthorizedError,
  ValidationError,
} from '../errors.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB JSON request body limit
const MAX_REST_START_URLS = 25;
const MAX_REST_PAGES_CAP = 100;
const MAX_REST_PREVIOUS_HASHES = 5_000;
const DEFAULT_FREE_TIER_MAX_PAGES = 25;
const DEFAULT_FREE_TIER_HOURLY_BUDGET = 120;
const GLOBAL_MAX_ACTIVE_FETCHES = 8;
const REQUEST_DEADLINE_MS = 25_000;
const SERVER_REQUEST_TIMEOUT_MS = 30_000;
const SERVER_HEADERS_TIMEOUT_MS = 15_000;

/**
 * Conservative shared hourly free-tier page budget limiter to protect 256 MB
 * Standby containers from abuse when no per-tenant `requestId` billing is active.
 */
class SharedFreeTierBudget {
  constructor(maxPagesPerHour) {
    this.maxPagesPerHour = Math.max(1, Math.floor(Number(maxPagesPerHour) || DEFAULT_FREE_TIER_HOURLY_BUDGET));
    this.windowStart = Date.now();
    this.used = 0;
  }

  _roll() {
    const now = Date.now();
    if (now - this.windowStart >= 3_600_000) {
      this.windowStart = now;
      this.used = 0;
    }
  }

  remaining() {
    this._roll();
    return Math.max(0, this.maxPagesPerHour - this.used);
  }

  consume(count = 1) {
    this._roll();
    if (this.used + count > this.maxPagesPerHour) {
      return false;
    }
    this.used += count;
    return true;
  }
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseRequestUrl(req) {
  const rawPath = req.url || '/';
  try {
    const rawHost =
      typeof req.headers.host === 'string' && req.headers.host.trim()
        ? req.headers.host.trim()
        : 'localhost';
    return new URL(rawPath, `http://${rawHost}`);
  } catch {
    return new URL(rawPath, 'http://localhost');
  }
}

async function readJsonBody(req) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError('Request body exceeds 1 MB limit.');
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;

  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError('Invalid JSON in request body.');
  }
}

function buildCorsHeaders(corsOrigin) {
  return {
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Api-Key, X-Actor-Request-Id, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  };
}

function sanitizePreviousHashes(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw);
  if (entries.length > MAX_REST_PREVIOUS_HASHES) {
    throw new ValidationError(
      `previousHashes exceeds maximum of ${MAX_REST_PREVIOUS_HASHES} entries.`,
    );
  }
  const clean = Object.create(null);
  for (const [k, v] of entries) {
    if (typeof k === 'string' && k.length > 0 && k.length <= 2048 && typeof v === 'string' && v.length <= 128) {
      clean[k] = v;
    }
  }
  return clean;
}

function sendJson(res, statusCode, payload, corsHeaders) {
  if (res.headersSent) {
    if (!res.destroyed && !res.writableEnded) res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders,
  });
  res.end(body);
}

const REQUEST_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

function extractValidatedRequestId(req, requireRequestId) {
  const rawReqId = req.headers['x-actor-request-id'];
  if (rawReqId === undefined) {
    if (requireRequestId) {
      throw new ValidationError('Missing required x-actor-request-id header.');
    }
    return undefined;
  }
  if (Array.isArray(rawReqId) || typeof rawReqId !== 'string' || !REQUEST_ID_REGEX.test(rawReqId)) {
    throw new ValidationError(
      'Invalid x-actor-request-id header. Expected a single value matching /^[A-Za-z0-9._:-]{1,128}$/.',
    );
  }
  return rawReqId;
}

function checkOptionalAuth(req, serverApiKey) {
  if (!serverApiKey) return;
  const authHeader = req.headers.authorization;
  const bearer =
    typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : undefined;
  const xApiKey =
    typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : undefined;
  const presented = bearer || xApiKey;
  if (!presented || !timingSafeEqualStr(presented, serverApiKey)) {
    throw new UnauthorizedError('Invalid or missing API key.');
  }
}

/**
 * Create a Node.js HTTP server exposing:
 *  - `GET /` and `GET /health` — honors `x-apify-container-server-readiness-probe` ONLY here
 *  - `POST /v1/crawl` — multi-tenant REST JSON (or NDJSON streaming via `stream: true`)
 *  - `POST /mcp` — stateless Streamable HTTP MCP endpoint
 *
 * Security & billing guarantees:
 *  - `SERVER_API_KEY` enforced pre-body-parse in standalone mode (`!isStandby`).
 *  - `x-apify-container-server-readiness-probe` NEVER bypasses auth/billing on POST routes.
 *  - Serialized per-request `BillingQueue` with `requestId` + unique `${idx}` `idempotencyKey`.
 *  - Conservative shared free-tier cap when no `onCharge` billing is active.
 *  - Global `ConcurrencySemaphore` with direct slot ownership handoff.
 *  - `res.headersSent` guards everywhere.
 *
 * @param {object} [baseOptions]
 * @param {boolean} [baseOptions.isStandby]
 * @param {string} [baseOptions.serverApiKey]
 * @param {string} [baseOptions.corsOrigin]
 * @param {number} [baseOptions.requestDeadlineMs]
 * @param {number} [baseOptions.globalMaxConcurrency]
 * @param {number} [baseOptions.freeTierMaxPages]
 * @param {number} [baseOptions.freeTierHourlyBudget]
 * @param {(ctx: { eventName: string, count: number, requestId?: string, idempotencyKey: string }) => Promise<{ eventChargeLimitReached?: boolean, chargedCount?: number } | void>} [baseOptions.onCharge]
 * @param {object} [baseOptions.crawlOptions]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [baseOptions.env]
 */
export function createHttpServer(baseOptions = {}) {
  const env = baseOptions.env || process.env;
  const isStandby = baseOptions.isStandby ?? env.APIFY_META_ORIGIN === 'STANDBY';
  const requireRequestId =
    baseOptions.requireRequestId ??
    (isStandby && (env.APIFY_IS_AT_HOME === '1' || env.APIFY_IS_AT_HOME === 'true'));
  const serverApiKey = baseOptions.serverApiKey ?? env.SERVER_API_KEY;
  const corsOrigin = baseOptions.corsOrigin ?? env.CORS_ORIGIN ?? '*';
  const corsHeaders = buildCorsHeaders(corsOrigin);
  const requestDeadlineMs = Number(baseOptions.requestDeadlineMs) || REQUEST_DEADLINE_MS;
  const freeTierMaxPages = Math.max(
    1,
    Number(baseOptions.freeTierMaxPages ?? env.FREE_TIER_MAX_PAGES) || DEFAULT_FREE_TIER_MAX_PAGES,
  );
  const freeTierBudget = new SharedFreeTierBudget(
    baseOptions.freeTierHourlyBudget ?? env.FREE_TIER_HOURLY_BUDGET ?? DEFAULT_FREE_TIER_HOURLY_BUDGET,
  );
  const semaphore = new ConcurrencySemaphore(
    Math.max(1, Number(baseOptions.globalMaxConcurrency) || GLOBAL_MAX_ACTIVE_FETCHES),
  );

  if (!isStandby && !serverApiKey && env.NODE_ENV !== 'test') {
    console.warn(
      `[${SERVER_NAME}] WARNING: SERVER_API_KEY is unset in standalone mode. /v1/crawl and /mcp are unauthenticated (capped by shared free-tier budget).`,
    );
  }

  const server = http.createServer(async (req, res) => {
    const abortController = new AbortController();
    const deadlineTimer = setTimeout(() => abortController.abort(), requestDeadlineMs);

    const onDisconnect = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    req.on('aborted', onDisconnect);
    res.on('close', onDisconnect);

    try {
      const url = parseRequestUrl(req);
      const isReadinessProbe = Boolean(req.headers['x-apify-container-server-readiness-probe']);

      if (req.method === 'OPTIONS') {
        if (!res.headersSent) {
          res.writeHead(204, corsHeaders);
        }
        res.end();
        return;
      }

      // Readiness probe is honored ONLY on GET / and GET /health
      if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
        sendJson(
          res,
          200,
          {
            status: 'ok',
            service: SERVER_NAME,
            version: SERVER_VERSION,
            publisher: 'VCorp Labs (vcorp-dev)',
            probe: isReadinessProbe || undefined,
            endpoints: {
              health: '/health',
              crawl: '/v1/crawl',
              mcp: '/mcp',
            },
          },
          corsHeaders,
        );
        return;
      }

      // Determine whether this request is billed/authenticated or subject to conservative free-tier cap
      const hasBilling = typeof baseOptions.onCharge === 'function';
      const isFreeTierRequest = !hasBilling && !serverApiKey;
      const effectiveMaxPagesCap = isFreeTierRequest ? freeTierMaxPages : MAX_REST_PAGES_CAP;

      if (req.method === 'POST' && url.pathname === '/v1/crawl') {
        // Enforce auth & x-actor-request-id validation BEFORE reading/parsing body
        if (!isStandby) checkOptionalAuth(req, serverApiKey);
        const requestId = extractValidatedRequestId(req, requireRequestId);
        const keyPrefix = `${requestId || 'rest'}:${crypto.randomUUID()}`;

        const body = (await readJsonBody(req)) || {};
        const rawStartUrls = Array.isArray(body.startUrls)
          ? body.startUrls
          : typeof body.url === 'string' && body.url.trim()
            ? [body.url]
            : null;

        if (!rawStartUrls || rawStartUrls.length === 0) {
          throw new ValidationError(
            'Request body must provide `startUrls` (array) or `url` (string).',
          );
        }
        if (rawStartUrls.length > MAX_REST_START_URLS) {
          throw new ValidationError(
            `Maximum ${MAX_REST_START_URLS} startUrls per REST request.`,
          );
        }

        if (isFreeTierRequest && freeTierBudget.remaining() <= 0) {
          sendJson(
            res,
            429,
            {
              error: {
                code: 'FREE_TIER_LIMIT_REACHED',
                status: 429,
                message: 'Shared free-tier hourly crawl budget exhausted. Try again later or configure billing.',
              },
            },
            corsHeaders,
          );
          return;
        }

        const streamNdjson = body.stream === true;
        const billing = new BillingQueue({
          onCharge: baseOptions.onCharge,
          requestId,
          keyPrefix,
        });

        if (streamNdjson && !res.headersSent) {
          res.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Cache-Control': 'no-cache',
            ...corsHeaders,
          });
        }

        const outcome = await crawlSite(rawStartUrls, {
          ...(baseOptions.crawlOptions || {}),
          maxPages: body.maxPages ?? (isFreeTierRequest ? Math.min(10, freeTierMaxPages) : 10),
          maxPagesCap: effectiveMaxPagesCap,
          maxDepth: body.maxDepth,
          sameOriginOnly: body.sameOriginOnly,
          useSitemap: body.useSitemap,
          useLlmsTxt: body.useLlmsTxt,
          includeGlobs: body.includeGlobs,
          excludeGlobs: body.excludeGlobs,
          includeFrontmatter: body.includeFrontmatter,
          includeRagChunks: body.includeRagChunks ?? body.ragChunks,
          chunkChars: body.chunkChars,
          overlapChars: body.overlapChars,
          previousHashes: sanitizePreviousHashes(body.previousHashes),
          maxConcurrency: body.maxConcurrency ?? body.concurrency,
          timeoutMs: body.timeoutMs,
          signal: abortController.signal,
          acquireSlot: () => semaphore.acquire(),
          releaseSlot: () => semaphore.release(),
          collectRecords: !streamNdjson,
          onResult: async (record, idx) => {
            // Check disconnect BEFORE charging or consuming free-tier budget
            if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
              return { keep: false, stop: true };
            }

            if (isFreeTierRequest && record.status === 'ok') {
              if (!freeTierBudget.consume(1)) {
                return { keep: false, stop: true };
              }
            }

            if (record.status === 'ok' && billing.onCharge) {
              const hashSuffix = record.contentHash ? record.contentHash.slice(0, 12) : 'nohash';
              const decision = await billing.charge({
                eventName: PPE_PAGE_CRAWLED_EVENT,
                count: 1,
                idempotencyKey: `${keyPrefix}:rest:${idx}:${hashSuffix}`,
              });
              if (!decision.allowed) {
                return { keep: false, stop: true };
              }
              if (streamNdjson && !res.destroyed && !res.writableEnded) {
                res.write(`${JSON.stringify({ type: 'record', data: record })}\n`);
              }
              return { keep: true, stop: decision.stop };
            }

            if (billing.chargeLimitReached) {
              return { keep: false, stop: true };
            }

            if (streamNdjson && !res.destroyed && !res.writableEnded) {
              res.write(`${JSON.stringify({ type: 'record', data: record })}\n`);
            }
            return { keep: true, stop: false };
          },
        });

        if (streamNdjson) {
          if (!res.destroyed && !res.writableEnded) {
            res.write(
              `${JSON.stringify({
                type: 'summary',
                data: {
                  ...outcome.summary,
                  chargedEvents: billing.chargedEvents,
                  droppedUncharged: billing.droppedUncharged,
                  chargeLimitReached: billing.chargeLimitReached,
                },
              })}\n`,
            );
            res.end();
          }
          return;
        }

        if (
          billing.chargeLimitReached &&
          billing.chargedEvents === 0 &&
          billing.droppedUncharged > 0
        ) {
          throw new PaymentRequiredError(
            'Apify Actor charge limit reached for this request. Increase maxTotalChargeUsd.',
          );
        }

        sendJson(
          res,
          200,
          {
            summary: outcome.summary,
            pages: outcome.records,
            chargedEvents: billing.chargedEvents,
            droppedUncharged: billing.droppedUncharged,
            chargeLimitReached: billing.chargeLimitReached,
          },
          corsHeaders,
        );
        return;
      }

      if (url.pathname === '/mcp') {
        if (!res.headersSent) {
          for (const [k, v] of Object.entries(corsHeaders)) {
            res.setHeader(k, v);
          }
        }

        if (req.method === 'POST') {
          if (!isStandby) checkOptionalAuth(req, serverApiKey);
          const requestId = extractValidatedRequestId(req, requireRequestId);
          const parsedBody = await readJsonBody(req);
          const mcpServer = createMcpServer({
            requestId,
            signal: abortController.signal,
            acquireSlot: () => semaphore.acquire(),
            releaseSlot: () => semaphore.release(),
            maxPagesCap: effectiveMaxPagesCap,
            freeTierBudget: isFreeTierRequest ? freeTierBudget : null,
            onCharge: baseOptions.onCharge,
            crawlOptions: baseOptions.crawlOptions,
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });

          res.on('close', () => {
            transport.close().catch(() => {});
            mcpServer.close().catch(() => {});
          });

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, parsedBody);
          return;
        }

        sendJson(
          res,
          405,
          {
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Method not allowed. Use POST /mcp for stateless Streamable HTTP MCP requests.',
            },
            id: null,
          },
          corsHeaders,
        );
        return;
      }

      sendJson(
        res,
        404,
        {
          error: {
            code: 'NOT_FOUND',
            status: 404,
            message: `Route ${req.method} ${url.pathname} not found.`,
          },
        },
        corsHeaders,
      );
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof CrawlerError) {
        sendJson(res, err.statusCode, err.toJSON(), corsHeaders);
        return;
      }
      if (
        err?.statusCode === 402 ||
        err?.type === 'charge-limit-reached' ||
        /charge.?limit/i.test(err?.message || '')
      ) {
        sendJson(
          res,
          402,
          new PaymentRequiredError(err?.message || 'Charge limit reached.').toJSON(),
          corsHeaders,
        );
        return;
      }
      sendJson(
        res,
        500,
        {
          error: {
            code: 'INTERNAL_ERROR',
            status: 500,
            message: err?.message || 'Unexpected server error.',
          },
        },
        corsHeaders,
      );
    } finally {
      clearTimeout(deadlineTimer);
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
    }
  });

  server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  return server;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(
    process.env.ACTOR_WEB_SERVER_PORT || process.env.ACTOR_STANDBY_PORT || process.env.PORT || 3000,
  );
  const host = process.env.HOST || '0.0.0.0';
  const server = createHttpServer();

  server.listen(port, host, () => {
    process.stdout.write(
      `[${SERVER_NAME}] HTTP & MCP server listening on http://${host}:${port} (/health, /v1/crawl, /mcp)\n`,
    );
  });
}
