import test from 'node:test';
import assert from 'node:assert/strict';
import { crawlSite } from '../src/crawler.js';
import { BillingQueue, ConcurrencySemaphore } from '../src/billing.js';
import { runActor, sanitizeStateKey, DEFAULT_STATE_STORE_NAME } from '../src/actor/runner.js';
import { ValidationError } from '../src/errors.js';

function makeMockFetcher(routes) {
  return async (url) => {
    const entry = routes[url];
    if (!entry) {
      return {
        url,
        finalUrl: url,
        statusCode: 404,
        headers: {},
        contentType: 'text/html',
        skippedContentType: false,
        body: '<h1>Not Found</h1>',
        byteLength: 18,
      };
    }
    return {
      url,
      finalUrl: entry.finalUrl || url,
      statusCode: entry.statusCode ?? 200,
      headers: entry.headers || {},
      contentType: entry.contentType || 'text/html; charset=utf-8',
      skippedContentType: Boolean(entry.skippedContentType),
      body: entry.body,
      byteLength: Buffer.byteLength(entry.body || '', 'utf8'),
    };
  };
}

test('crawlSite auto-discovers llms.txt & sitemap.xml, streams with collectRecords: false, and respects globs & stateKey diffing', async () => {
  const routes = {
    'https://docs.example.com/': {
      body: '<html><head><title>Home</title></head><body><main><h1>Docs Home</h1><p>Welcome to fast markdown crawling for modern AI pipelines and RAG search.</p><a href="https://external.org/out">Out</a></main></body></html>',
    },
    'https://docs.example.com/llms.txt': {
      contentType: 'text/plain',
      body: '# Docs\n- [Guide](/docs/guide)\n- [Blog](/blog/ignored)\n',
    },
    'https://docs.example.com/llms-full.txt': {
      contentType: 'text/markdown',
      body: '# Full Docs\nComplete reference content for LLMs.',
    },
    'https://docs.example.com/sitemap.xml': {
      contentType: 'application/xml',
      body: '<urlset><url><loc>https://docs.example.com/docs/api</loc></url><url><loc>https://docs.example.com/docs/changelog/v1</loc></url></urlset>',
    },
    'https://docs.example.com/docs/guide': {
      body: '<html><head><title>Guide</title></head><body><main><h1>Guide</h1><p>Install the SDK and stream clean markdown pages directly into your vector database.</p></main></body></html>',
    },
    'https://docs.example.com/docs/api': {
      body: '<html><head><title>API</title></head><body><main><h1>API</h1><p>Call POST /v1/crawl to fetch documentation pages and compute SHA-256 hashes.</p></main></body></html>',
    },
  };

  const streamed = [];
  const kv = new Map();
  const charges = [];

  const actorApi = {
    pushData: async (rec) => streamed.push(rec),
    getValue: async (k) => kv.get(k),
    setValue: async (k, v) => kv.set(k, v),
    charge: async (opts) => {
      charges.push(opts);
      return { chargedCount: opts.count, eventChargeLimitReached: false };
    },
  };

  // Run 1: all pages are "new"
  const s1 = await runActor({
    runId: 'run-1',
    input: {
      startUrls: [{ url: 'https://docs.example.com/' }],
      maxPages: 10,
      maxDepth: 2,
      sameOriginOnly: true,
      useSitemap: true,
      useLlmsTxt: true,
      includeGlobs: ['https://docs.example.com/docs/**'],
      excludeGlobs: ['**/changelog/**'],
      includeRagChunks: true,
      chunkChars: 400,
      overlapChars: 50,
      stateKey: 'docs/state:key!',
    },
    actorApi,
    crawlOptions: { fetchFn: makeMockFetcher(routes) },
    log: () => {},
  });

  assert.equal(sanitizeStateKey('docs/state:key!'), 'docs_state_key_');
  assert.equal(s1.pagesOk, 3);
  assert.equal(s1.pagesNew, 3);
  assert.equal(s1.pagesUpdated, 0);
  assert.equal(s1.pagesUnchanged, 0);
  assert.equal(s1.llmsTxtDiscovery[0].llmsTxtFound, true);
  assert.equal(s1.llmsTxtDiscovery[0].llmsFullTxtFound, true);
  assert.equal(s1.sitemapDiscovery[0].found, true);
  assert.equal(s1.actorStartCharged, true);
  assert.equal(s1.pageEventsCharged, 3);
  assert.equal(charges[0].eventName, 'actor-start');
  assert.match(charges[0].idempotencyKey, /^run-1:[0-9a-f-]{36}:actor-start$/);
  assert.ok(charges.slice(1).every((c) => c.eventName === 'page-crawled'));
  // Every page-crawled idempotencyKey must be unique and include idx
  assert.equal(new Set(charges.map((c) => c.idempotencyKey)).size, charges.length);
  assert.ok(streamed.every((r) => Array.isArray(r.ragChunks) && r.ragChunks.length >= 1));
  // External & excluded URLs must NOT be crawled
  assert.ok(!streamed.some((r) => r.url.includes('external.org')));
  assert.ok(!streamed.some((r) => r.url.includes('/blog/ignored')));
  assert.ok(!streamed.some((r) => r.url.includes('/changelog/')));

  // Run 2: mutate one page -> 1 updated, 2 unchanged!
  routes['https://docs.example.com/docs/api'].body =
    '<html><head><title>API v2</title></head><body><main><h1>API v2</h1><p>Updated documentation body with brand new endpoints and examples.</p></main></body></html>';
  streamed.length = 0;

  const s2 = await runActor({
    runId: 'run-2',
    input: {
      startUrls: ['https://docs.example.com/'],
      maxPages: 10,
      includeGlobs: ['https://docs.example.com/docs/**'],
      excludeGlobs: ['**/changelog/**'],
      stateKey: 'docs/state:key!',
    },
    actorApi,
    crawlOptions: { fetchFn: makeMockFetcher(routes) },
    log: () => {},
  });

  assert.equal(s2.pagesNew, 0);
  assert.equal(s2.pagesUpdated, 1);
  assert.equal(s2.pagesUnchanged, 2);

  // Verify collectRecords: false returns empty array
  const direct = await crawlSite(['https://docs.example.com/'], {
    maxPages: 1,
    maxDepth: 0,
    collectRecords: false,
    fetchFn: makeMockFetcher(routes),
  });
  assert.deepEqual(direct.records, []);
  assert.equal(direct.summary.pagesOk, 1);
});

test('BillingQueue serializes concurrent calls and guarantees zero uncharged leaks on eventChargeLimitReached', async () => {
  let inFlight = 0;
  let maxConcurrentSeen = 0;
  let chargeCalls = 0;

  const billing = new BillingQueue({
    requestId: 'req-abc',
    onCharge: async (opts) => {
      inFlight++;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      chargeCalls++;
      inFlight--;
      assert.equal(opts.requestId, 'req-abc');
      if (chargeCalls === 2) {
        return { chargedCount: 1, eventChargeLimitReached: true };
      }
      if (chargeCalls > 2) {
        throw new Error('Should never call onCharge after limit latch!');
      }
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  const results = await Promise.all([
    billing.charge({ eventName: 'page-crawled', count: 1, idempotencyKey: 'k:0' }),
    billing.charge({ eventName: 'page-crawled', count: 1, idempotencyKey: 'k:1' }),
    billing.charge({ eventName: 'page-crawled', count: 1, idempotencyKey: 'k:2' }),
    billing.charge({ eventName: 'page-crawled', count: 1, idempotencyKey: 'k:3' }),
  ]);

  assert.equal(maxConcurrentSeen, 1, 'BillingQueue must execute strictly serially');
  assert.equal(chargeCalls, 2);
  assert.equal(results.filter((r) => r.allowed).length, 2);
  assert.equal(results.filter((r) => !r.allowed && r.dropped).length, 2);
  assert.equal(billing.chargedEvents, 2);
  assert.equal(billing.droppedUncharged, 2);
  assert.equal(billing.chargeLimitReached, true);
});

test('runActor never charges challenge_blocked, spa_empty, blocked, or error pages and drops uncharged on chargedCount=0', async () => {
  const routes = {
    'https://mix.example.com/ok': {
      body: '<html><body><main><h1>Valid</h1><p>This is a genuine readable documentation page with enough words to pass checks.</p></main></body></html>',
    },
    'https://mix.example.com/cf': {
      statusCode: 200,
      headers: { server: 'cloudflare' },
      body: '<html><title>Just a moment...</title><body>Enable JavaScript and cookies to continue /cdn-cgi/challenge-platform/</body></html>',
    },
    'https://mix.example.com/spa': {
      statusCode: 200,
      body: '<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
    },
  };

  const pushed = [];
  const charged = [];
  const summary = await runActor({
    runId: 'run-mix',
    input: {
      startUrls: [
        'https://mix.example.com/ok',
        'https://mix.example.com/cf',
        'https://mix.example.com/spa',
        'https://mix.example.com/missing',
      ],
      maxPages: 10,
      maxDepth: 0,
      useLlmsTxt: false,
      useSitemap: false,
    },
    actorApi: {
      pushData: async (r) => pushed.push(r),
      setValue: async () => {},
      charge: async (opts) => {
        charged.push(opts);
        return { chargedCount: 1, eventChargeLimitReached: false };
      },
    },
    crawlOptions: { fetchFn: makeMockFetcher(routes) },
    log: () => {},
  });

  assert.equal(summary.pagesOk, 1);
  assert.equal(summary.pagesChallengeBlocked, 1);
  assert.equal(summary.pagesSpaEmpty, 1);
  assert.equal(summary.pagesError, 1);
  assert.equal(summary.pageEventsCharged, 1);
  assert.equal(charged.length, 2); // actor-start + 1 ok page

  // Now simulate chargedCount === 0 on page-crawled -> must drop record!
  const pushed2 = [];
  const summary2 = await runActor({
    runId: 'run-zero',
    input: {
      startUrls: ['https://mix.example.com/ok'],
      maxPages: 1,
      maxDepth: 0,
      useLlmsTxt: false,
      useSitemap: false,
    },
    actorApi: {
      pushData: async (r) => pushed2.push(r),
      setValue: async () => {},
      charge: async (opts) =>
        opts.eventName === 'actor-start'
          ? { chargedCount: 1, eventChargeLimitReached: false }
          : { chargedCount: 0, eventChargeLimitReached: true },
    },
    crawlOptions: { fetchFn: makeMockFetcher(routes) },
    log: () => {},
  });

  assert.equal(pushed2.length, 0, 'Must never push uncharged ok record');
  assert.equal(summary2.droppedUnchargedPages, 1);
  assert.equal(summary2.chargeLimitReached, true);
});

test('ConcurrencySemaphore transfers ownership directly without exceeding limit', async () => {
  const sem = new ConcurrencySemaphore(2);
  let active = 0;
  let peak = 0;

  await Promise.all(
    Array.from({ length: 10 }, async () => {
      await sem.acquire();
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      sem.release();
    }),
  );

  assert.equal(peak, 2);
  assert.equal(sem.active, 0);
});

test('P0 regressions: persistent named state store, reserved RUN_SUMMARY rejected, HEAD probe & semaphore on discovery, empty 200 unbilled', async () => {
  const charged = [];
  // Reserved keys rejected BEFORE actor-start is charged
  await assert.rejects(
    () =>
      runActor({
        input: { startUrls: ['https://example.com/'], stateKey: 'run_summary' },
        actorApi: {
          pushData: async () => {},
          setValue: async () => {},
          charge: async (opts) => {
            charged.push(opts);
            return { chargedCount: 1 };
          },
        },
      }),
    ValidationError,
  );
  assert.equal(charged.length, 0, 'Must not charge actor-start when stateKey is reserved');

  // Verify openStateStore receives named store and discovery uses HEAD + semaphore
  const openedStores = [];
  const namedKv = new Map();
  const methodsSeen = new Map();
  let slotAcquires = 0;
  let slotReleases = 0;
  let semActive = 0;
  let semPeak = 0;

  const mockFetch = async (url, opts = {}) => {
    methodsSeen.set(url, opts.method || 'GET');
    if (url.endsWith('/llms-full.txt')) {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: { 'content-length': '65536' },
        contentType: 'text/markdown',
        skippedContentType: false,
        body: '',
        byteLength: 0,
      };
    }
    if (url.endsWith('/empty')) {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: {},
        contentType: 'text/html',
        skippedContentType: false,
        body: '<html><head></head><body><script>/* only comment */</script></body></html>',
        byteLength: 70,
      };
    }
    if (url === 'https://persisted.example.com/') {
      return {
        url,
        finalUrl: url,
        statusCode: 200,
        headers: {},
        contentType: 'text/html',
        skippedContentType: false,
        body: '<html><body><main><h1>Hello</h1><p>Persistent store test body with enough words to be valid.</p></main></body></html>',
        byteLength: 120,
      };
    }
    return {
      url,
      finalUrl: url,
      statusCode: 404,
      headers: {},
      contentType: 'text/html',
      skippedContentType: false,
      body: '',
      byteLength: 0,
    };
  };

  const summary = await runActor({
    runId: 'run-persist',
    input: {
      startUrls: ['https://persisted.example.com/', 'https://persisted.example.com/empty'],
      maxPages: 2,
      maxDepth: 0,
      useLlmsTxt: true,
      useSitemap: true,
      stateKey: 'my-docs',
    },
    actorApi: {
      pushData: async () => {},
      setValue: async () => {},
      openStateStore: async (name) => {
        openedStores.push(name);
        return {
          getValue: async (k) => namedKv.get(k),
          setValue: async (k, v) => namedKv.set(k, v),
        };
      },
      charge: async (opts) => {
        charged.push(opts);
        return { chargedCount: 1, eventChargeLimitReached: false };
      },
    },
    crawlOptions: {
      fetchFn: mockFetch,
      acquireSlot: async () => {
        slotAcquires++;
        semActive++;
        semPeak = Math.max(semPeak, semActive);
      },
      releaseSlot: () => {
        slotReleases++;
        semActive--;
      },
    },
    log: () => {},
  });

  assert.deepEqual(openedStores, [DEFAULT_STATE_STORE_NAME]);
  assert.equal(namedKv.has('my-docs'), true);
  assert.equal(methodsSeen.get('https://persisted.example.com/llms-full.txt'), 'HEAD');
  assert.equal(slotAcquires, slotReleases);
  assert.ok(slotAcquires >= 5, 'Discovery + page fetches must all use semaphore');
  assert.equal(summary.pagesOk, 1);
  assert.equal(summary.pagesEmpty, 1);
  assert.equal(summary.pageEventsCharged, 1); // empty 200 NOT billed!
  assert.equal(summary.llmsTxtDiscovery[0].llmsFullTxtFound, true);
  assert.equal(summary.llmsTxtDiscovery[0].llmsFullTxtTokenEstimate, Math.ceil(65536 / 4));
});

test('Round-2 P0 regression: BillingQueue rejects undefined, {}, NaN, -1, "0", floats, and partial undercharge', async () => {
  const invalidResponses = [undefined, {}, { chargedCount: NaN }, { chargedCount: Infinity }, { chargedCount: -1 }, { chargedCount: '0' }, { chargedCount: 0.5 }];

  for (const resp of invalidResponses) {
    const b = new BillingQueue({
      onCharge: async () => resp,
    });
    const out = await b.charge({ eventName: 'page-crawled', count: 1, idempotencyKey: 'k' });
    assert.equal(out.allowed, false, `Must reject ${JSON.stringify(resp)}`);
    assert.equal(out.stop, true);
    assert.equal(out.dropped, true);
    assert.equal(out.reason, 'invalid_charge_result');
    assert.equal(b.chargeLimitReached, true);
    assert.equal(b.chargedEvents, 0);
    assert.equal(b.droppedUncharged, 1);
  }

  // Partial undercharge (0 < chargedCount < count) must latch and deny release
  const bPartial = new BillingQueue({
    onCharge: async () => ({ chargedCount: 2, eventChargeLimitReached: false }),
  });
  const pOut = await bPartial.charge({ eventName: 'page-crawled', count: 5, idempotencyKey: 'k-partial' });
  assert.equal(pOut.allowed, false);
  assert.equal(pOut.stop, true);
  assert.equal(pOut.dropped, true);
  assert.equal(pOut.chargedCount, 2);
  assert.equal(pOut.reason, 'limit_reached');
  assert.equal(bPartial.chargedEvents, 2);
  assert.equal(bPartial.droppedUncharged, 3);
  assert.equal(bPartial.chargeLimitReached, true);

  // Invalid startUrls rejected BEFORE charging actor-start
  let startCharged = false;
  await assert.rejects(
    () =>
      runActor({
        input: { startUrls: [] },
        actorApi: {
          pushData: async () => {},
          setValue: async () => {},
          charge: async () => {
            startCharged = true;
            return { chargedCount: 1 };
          },
        },
      }),
    ValidationError,
  );
  assert.equal(startCharged, false, 'Must not charge actor-start when startUrls is empty');
});
