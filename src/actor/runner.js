import crypto from 'node:crypto';
import { crawlSite } from '../crawler.js';
import { normalizeStartUrls } from '../discovery.js';
import { BillingQueue } from '../billing.js';
import { ValidationError } from '../errors.js';

export const PPE_ACTOR_START_EVENT = 'actor-start';
export const PPE_PAGE_CRAWLED_EVENT = 'page-crawled';
export const MAX_START_URLS = 500;
export const DEFAULT_STATE_STORE_NAME = 'fast-markdown-crawler-state';
const RESERVED_STATE_KEYS = new Set(['RUN_SUMMARY', 'INPUT']);

/**
 * Sanitize an optional `stateKey` into a safe Apify KV Store record key.
 * Rejects reserved keys (`RUN_SUMMARY`, `INPUT`) case-insensitively.
 *
 * @param {any} rawKey
 * @returns {string | null}
 */
export function sanitizeStateKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  if (!cleaned) return null;
  if (RESERVED_STATE_KEYS.has(cleaned.toUpperCase())) {
    throw new ValidationError(
      `Reserved stateKey "${cleaned}" is not allowed (conflicts with system KV store keys).`,
    );
  }
  return cleaned;
}

/**
 * Sanitize a named persistent Apify Key-Value Store name.
 * @param {any} rawName
 * @returns {string}
 */
export function sanitizeStateStoreName(rawName) {
  if (typeof rawName !== 'string') return DEFAULT_STATE_STORE_NAME;
  const trimmed = rawName.trim();
  if (!trimmed) return DEFAULT_STATE_STORE_NAME;
  const cleaned = trimmed.replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  return cleaned || DEFAULT_STATE_STORE_NAME;
}

/**
 * Core Apify batch Actor runner with strict zero-leak serialized PPE billing,
 * `collectRecords: false` streaming, and persistent named KV store `stateKey` diffing.
 *
 * @param {object} params
 * @param {Record<string, any>} [params.input={}]
 * @param {object} params.actorApi
 * @param {(data: any) => Promise<void>} params.actorApi.pushData
 * @param {(key: string, value: any) => Promise<void>} params.actorApi.setValue
 * @param {(key: string) => Promise<any>} [params.actorApi.getValue]
 * @param {(storeName: string) => Promise<{ getValue: (key: string) => Promise<any>, setValue: (key: string, value: any) => Promise<void> }>} [params.actorApi.openStateStore]
 * @param {(opts: { eventName: string, count: number, idempotencyKey?: string }) => Promise<{ eventChargeLimitReached?: boolean, chargedCount?: number } | void>} [params.actorApi.charge]
 * @param {(msg: string) => void} [params.log]
 * @param {object} [params.crawlOptions]
 * @param {string} [params.runId]
 */
export async function runActor({
  input = {},
  actorApi,
  log = (msg) => process.stdout.write(`${msg}\n`),
  crawlOptions = {},
  runId = crypto.randomUUID(),
}) {
  if (Array.isArray(input.startUrls) && input.startUrls.length > MAX_START_URLS) {
    throw new ValidationError(
      `Batch input exceeds maximum of ${MAX_START_URLS} startUrls (received ${input.startUrls.length}).`,
    );
  }

  // Validate startUrls & stateKey BEFORE charging actor-start!
  if (normalizeStartUrls(input.startUrls).length === 0) {
    throw new ValidationError('`startUrls` must contain at least one valid http(s) URL.');
  }
  const stateKey = sanitizeStateKey(input.stateKey);
  const stateStoreName = stateKey ? sanitizeStateStoreName(input.stateStoreName) : null;
  const keyPrefix = `${runId}:${crypto.randomUUID()}`;

  const billing = new BillingQueue({
    onCharge: typeof actorApi.charge === 'function' ? actorApi.charge : undefined,
    keyPrefix,
  });

  let actorStartCharged = false;
  if (billing.onCharge) {
    const startRes = await billing.charge({
      eventName: PPE_ACTOR_START_EVENT,
      count: 1,
      idempotencyKey: `${keyPrefix}:actor-start`,
    });
    actorStartCharged = startRes.allowed && startRes.chargedCount > 0;
    if (startRes.stop || !actorStartCharged) {
      const emptySummary = {
        requestedStartUrls: Array.isArray(input.startUrls) ? input.startUrls.length : 0,
        pagesCrawled: 0,
        pagesOk: 0,
        pushedPages: 0,
        stateKey,
        stateStoreName,
        actorStartCharged,
        pageEventsCharged: 0,
        droppedUnchargedPages: billing.droppedUncharged,
        chargeLimitReached: true,
        durationMs: 0,
      };
      await actorApi.setValue('RUN_SUMMARY', emptySummary);
      log('[INFO] Charge limit reached on actor-start. Stopping cleanly without crawling.');
      return emptySummary;
    }
  }

  // Open persistent named KV store for cross-run SHA-256 diffing (falls back to actorApi only if openStateStore is omitted)
  let stateStore = null;
  let previousHashes = undefined;
  if (stateKey) {
    if (typeof actorApi.openStateStore === 'function') {
      stateStore = await actorApi.openStateStore(stateStoreName);
    } else if (typeof actorApi.getValue === 'function' && typeof actorApi.setValue === 'function') {
      stateStore = {
        getValue: (k) => actorApi.getValue(k),
        setValue: (k, v) => actorApi.setValue(k, v),
      };
    }

    if (stateStore && typeof stateStore.getValue === 'function') {
      const existing = await stateStore.getValue(stateKey);
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        previousHashes = existing;
      }
    }
  }

  let pushedPages = 0;

  const { summary, updatedHashes } = await crawlSite(input.startUrls, {
    ...crawlOptions,
    maxPages: input.maxPages,
    maxDepth: input.maxDepth,
    sameOriginOnly: input.sameOriginOnly,
    useSitemap: input.useSitemap,
    useLlmsTxt: input.useLlmsTxt,
    includeGlobs: input.includeGlobs,
    excludeGlobs: input.excludeGlobs,
    includeFrontmatter: input.includeFrontmatter,
    includeRagChunks: input.includeRagChunks ?? input.ragChunks,
    chunkChars: input.chunkChars,
    overlapChars: input.overlapChars,
    maxConcurrency: input.maxConcurrency,
    timeoutMs: input.timeoutMs,
    previousHashes,
    collectRecords: false, // Stream directly to Dataset — constant low RAM
    onResult: async (record, idx) => {
      if (record.status === 'ok' && billing.onCharge) {
        const hashSuffix = record.contentHash ? record.contentHash.slice(0, 12) : 'nohash';
        const chargeDecision = await billing.charge({
          eventName: PPE_PAGE_CRAWLED_EVENT,
          count: 1,
          idempotencyKey: `${keyPrefix}:${idx}:${hashSuffix}`,
        });

        if (!chargeDecision.allowed) {
          log(`[INFO] Dropping uncharged page ${record.url} (charge limit reached). Stopping cleanly.`);
          return { keep: false, stop: true };
        }

        await actorApi.pushData(record);
        pushedPages++;
        return { keep: true, stop: chargeDecision.stop };
      }

      if (billing.chargeLimitReached) {
        return { keep: false, stop: true };
      }

      await actorApi.pushData(record);
      pushedPages++;
      return { keep: true, stop: false };
    },
  });

  if (stateKey && stateStore && typeof stateStore.setValue === 'function') {
    await stateStore.setValue(stateKey, updatedHashes);
  }

  const finalSummary = {
    ...summary,
    pushedPages,
    stateKey,
    stateStoreName,
    actorStartCharged,
    pageEventsCharged: Math.max(0, billing.chargedEvents - (actorStartCharged ? 1 : 0)),
    droppedUnchargedPages: billing.droppedUncharged,
    chargeLimitReached: billing.chargeLimitReached,
  };

  await actorApi.setValue('RUN_SUMMARY', finalSummary);
  log(
    `[INFO] Run complete: ${summary.pagesOk}/${summary.pagesCrawled} ok ` +
      `(${summary.pagesNew} new, ${summary.pagesUpdated} updated, ${summary.pagesUnchanged} unchanged, ` +
      `${summary.pagesChallengeBlocked} challenge_blocked, ${summary.pagesSpaEmpty} spa_empty, ` +
      `${summary.pagesEmpty} empty, ${summary.pagesBlocked} blocked, ${summary.pagesError} errors, ` +
      `${billing.droppedUncharged} dropped_uncharged) in ${summary.durationMs}ms.`,
  );
  return finalSummary;
}
