import test from 'node:test';
import assert from 'node:assert/strict';
import { createHttpServer } from '../src/mcp/http.js';

function makeRoutes() {
  const routes = {
    'https://site.example.com/': {
      statusCode: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<html><head><title>Site Home</title></head><body><main><h1>Hello RAG</h1><p>Clean markdown extracted at 256 MB RAM with zero headless browser overhead.</p></main></body></html>',
    },
    'https://site.example.com/llms.txt': {
      statusCode: 200,
      contentType: 'text/plain; charset=utf-8',
      body: '# Site\n- [Docs](https://site.example.com/docs)\n',
    },
    'https://site.example.com/llms-full.txt': {
      statusCode: 200,
      contentType: 'text/markdown; charset=utf-8',
      body: '# Full\n' + 'Everything in one file. '.repeat(2200), // ~52 KB -> 4 metered events (16 KB each)
    },
    'https://site.example.com/docs': {
      statusCode: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<html><head><title>Docs</title></head><body><main><h1>Documentation</h1><p>Detailed guide for integrating the streaming MCP endpoint.</p></main></body></html>',
    },
  };

  return async (url) => {
    const e = routes[url];
    if (!e) {
      return {
        url,
        finalUrl: url,
        statusCode: 404,
        headers: {},
        contentType: 'text/html',
        skippedContentType: false,
        body: 'Not found',
        byteLength: 9,
      };
    }
    return {
      url,
      finalUrl: url,
      statusCode: e.statusCode,
      headers: {},
      contentType: e.contentType,
      skippedContentType: false,
      body: e.body,
      byteLength: Buffer.byteLength(e.body, 'utf8'),
    };
  };
}

async function startTestServer(opts = {}) {
  const server = createHttpServer({
    crawlOptions: { fetchFn: makeRoutes() },
    env: { NODE_ENV: 'test' },
    ...opts,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function parseMcpResponse(res) {
  const text = await res.text();
  if (text.startsWith('event:') || text.includes('\ndata:')) {
    const dataLine = text
      .split('\n')
      .find((l) => l.startsWith('data:'));
    return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(text);
}

test('GET /health honors readiness probe ONLY on GET / and GET /health; SERVER_API_KEY checked pre-body-parse in standalone mode', async () => {
  const srv = await startTestServer({ isStandby: false, serverApiKey: 'secret-123' });
  try {
    const h = await fetch(`${srv.baseUrl}/health`, {
      headers: { 'x-apify-container-server-readiness-probe': 'true' },
    });
    assert.equal(h.status, 200);
    const hj = await h.json();
    assert.equal(hj.status, 'ok');
    assert.equal(hj.probe, true);

    // Readiness probe header MUST NOT bypass auth on POST /v1/crawl or POST /mcp
    const unauthCrawl = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-apify-container-server-readiness-probe': 'true',
      },
      body: 'not-even-valid-json{{{',
    });
    assert.equal(unauthCrawl.status, 401, 'Auth must fire BEFORE JSON body parse');

    const unauthMcp = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-apify-container-server-readiness-probe': 'true',
      },
      body: '{}',
    });
    assert.equal(unauthMcp.status, 401);

    // Authorized POST /v1/crawl succeeds
    const ok = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-123',
      },
      body: JSON.stringify({ url: 'https://site.example.com/', maxPages: 1, maxDepth: 0 }),
    });
    assert.equal(ok.status, 200);
    const okJson = await ok.json();
    assert.equal(okJson.summary.pagesOk, 1);
    assert.ok(okJson.pages[0].markdown.includes('# Hello RAG'));
  } finally {
    await srv.close();
  }
});

test('Standby POST /v1/crawl charges with requestId & unique idempotencyKey, supports NDJSON stream, and returns 402 on budget exhaustion', async () => {
  const charges = [];
  let exhaust = false;

  const srv = await startTestServer({
    isStandby: true,
    onCharge: async (opts) => {
      charges.push(opts);
      if (exhaust) return { chargedCount: 0, eventChargeLimitReached: true };
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-request-id': 'tenant-req-42',
      },
      body: JSON.stringify({
        startUrls: ['https://site.example.com/'],
        maxPages: 5,
        useLlmsTxt: true,
        useSitemap: false,
        includeRagChunks: true,
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.summary.pagesOk, 2);
    assert.equal(json.chargedEvents, 2);
    assert.ok(charges.every((c) => c.requestId === 'tenant-req-42'));
    assert.equal(new Set(charges.map((c) => c.idempotencyKey)).size, 2);

    // NDJSON streaming mode
    const streamRes = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-request-id': 'tenant-req-stream',
      },
      body: JSON.stringify({
        url: 'https://site.example.com/',
        maxPages: 1,
        maxDepth: 0,
        stream: true,
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /application\/x-ndjson/);
    const lines = (await streamRes.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].type, 'record');
    assert.equal(lines[1].type, 'summary');

    // Budget exhausted -> 402
    exhaust = true;
    const payRes = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-actor-request-id': 'tenant-req-broke',
      },
      body: JSON.stringify({
        url: 'https://site.example.com/',
        maxPages: 1,
        maxDepth: 0,
      }),
    });
    assert.equal(payRes.status, 402);
  } finally {
    await srv.close();
  }
});

test('POST /mcp exposes crawl_url_to_markdown, crawl_site_to_markdown, and fetch_llms_txt cleanly', async () => {
  const charges = [];
  const srv = await startTestServer({
    isStandby: true,
    onCharge: async (opts) => {
      charges.push(opts);
      return { chargedCount: opts.count, eventChargeLimitReached: false };
    },
  });

  try {
    const mcpHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'x-actor-request-id': 'mcp-req-99',
    };

    // 1. tools/list
    const listRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(listRes.status, 200);
    const listJson = await parseMcpResponse(listRes);
    const names = listJson.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['crawl_site_to_markdown', 'crawl_url_to_markdown', 'fetch_llms_txt']);

    // 2. crawl_url_to_markdown
    const singleRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'crawl_url_to_markdown',
          arguments: { url: 'https://site.example.com/', includeRagChunks: true },
        },
      }),
    });
    const singleJson = await parseMcpResponse(singleRes);
    const singlePayload = JSON.parse(singleJson.result.content[0].text);
    assert.equal(singlePayload.status, 'ok');
    assert.ok(singlePayload.markdown.includes('# Hello RAG'));
    assert.equal(singlePayload.chargedEvents, 1);

    // 3. crawl_site_to_markdown
    const siteRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'crawl_site_to_markdown',
          arguments: { startUrls: ['https://site.example.com/'], maxPages: 5, useSitemap: false },
        },
      }),
    });
    const siteJson = await parseMcpResponse(siteRes);
    const sitePayload = JSON.parse(siteJson.result.content[0].text);
    assert.equal(sitePayload.summary.pagesOk, 2);
    assert.equal(sitePayload.chargedEvents, 2);

    // 4. fetch_llms_txt
    const llmsRes = await fetch(`${srv.baseUrl}/mcp`, {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'fetch_llms_txt',
          arguments: { url: 'https://site.example.com/', includeFullText: true },
        },
      }),
    });
    const llmsJson = await parseMcpResponse(llmsRes);
    const llmsPayload = JSON.parse(llmsJson.result.content[0].text);
    assert.equal(llmsPayload.llmsTxt.found, true);
    assert.equal(llmsPayload.llmsFullTxt.found, true);
    assert.ok(llmsPayload.llmsTxt.urls.includes('https://site.example.com/docs'));
    assert.ok(llmsPayload.meteredEvents >= 3, `Expected proportional metering >=3 events, got ${llmsPayload.meteredEvents}`);
    assert.equal(llmsPayload.chargedEvents, llmsPayload.meteredEvents);

    assert.equal(charges.length, 4);
    assert.ok(charges.every((c) => c.requestId === 'mcp-req-99'));
    assert.equal(new Set(charges.map((c) => c.idempotencyKey)).size, 4);
    // Verify full UUID nonce inside idempotencyKey
    assert.ok(charges.every((c) => /mcp-req-99:[0-9a-f-]{36}:/.test(c.idempotencyKey)));

    // Non-POST on /mcp returns 405
    const getMcp = await fetch(`${srv.baseUrl}/mcp`);
    assert.equal(getMcp.status, 405);
  } finally {
    await srv.close();
  }
});

test('conservative shared free-tier budget enforces 429 across /v1/crawl AND all 3 /mcp tools', async () => {
  const srv = await startTestServer({
    isStandby: false,
    freeTierMaxPages: 2,
    freeTierHourlyBudget: 1,
  });

  const mcpHeaders = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };

  try {
    const r1 = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://site.example.com/', maxPages: 1, maxDepth: 0 }),
    });
    assert.equal(r1.status, 200);

    const r2 = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://site.example.com/', maxPages: 1, maxDepth: 0 }),
    });
    assert.equal(r2.status, 429);

    // ALL 3 MCP tools must also enforce the exhausted free-tier budget!
    for (const [id, name, args] of [
      [1, 'crawl_url_to_markdown', { url: 'https://site.example.com/' }],
      [2, 'crawl_site_to_markdown', { startUrls: ['https://site.example.com/'], maxPages: 1 }],
      [3, 'fetch_llms_txt', { url: 'https://site.example.com/', includeFullText: true }],
    ]) {
      const mRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
      });
      const mJson = await parseMcpResponse(mRes);
      assert.equal(mJson.result.isError, true, `${name} must return error when free-tier exhausted`);
      const errBody = JSON.parse(mJson.result.content[0].text);
      assert.equal(errBody.error.status, 429, `${name} must return 429 FREE_TIER_LIMIT_REACHED`);
    }
  } finally {
    await srv.close();
  }

  // Oversized previousHashes map rejected with 400 on /v1/crawl
  const srv2 = await startTestServer({
    isStandby: false,
    freeTierMaxPages: 5,
    freeTierHourlyBudget: 100,
  });
  try {
    const hugeHashes = {};
    for (let i = 0; i < 5001; i++) hugeHashes[`https://x.com/${i}`] = 'abc';
    const bigRes = await fetch(`${srv2.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://site.example.com/', previousHashes: hugeHashes }),
    });
    assert.equal(bigRes.status, 400);
  } finally {
    await srv2.close();
  }
});

test('Round-2 P0 regression: x-actor-request-id strict allowlist validation and required in Apify Standby', async () => {
  const srv = await startTestServer({
    isStandby: true,
    requireRequestId: true,
    onCharge: async (opts) => ({ chargedCount: opts.count, eventChargeLimitReached: false }),
  });

  try {
    // Missing x-actor-request-id -> 400 pre-body-parse
    const missing = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });
    assert.equal(missing.status, 400);

    // Invalid chars (space / comma / control / >128 chars) -> 400 on both /v1/crawl and /mcp
    for (const bad of ['bad id', 'a,b', 'x'.repeat(129)]) {
      const rCrawl = await fetch(`${srv.baseUrl}/v1/crawl`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-actor-request-id': bad },
        body: JSON.stringify({ url: 'https://site.example.com/', maxPages: 1 }),
      });
      assert.equal(rCrawl.status, 400, `Expected 400 for bad requestId "${bad}"`);

      const rMcp = await fetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-actor-request-id': bad },
        body: '{}',
      });
      assert.equal(rMcp.status, 400, `Expected 400 on /mcp for bad requestId "${bad}"`);
    }

    // Valid requestId succeeds
    const ok = await fetch(`${srv.baseUrl}/v1/crawl`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-actor-request-id': 'req_01.ab-CD:99' },
      body: JSON.stringify({ url: 'https://site.example.com/', maxPages: 1, maxDepth: 0 }),
    });
    assert.equal(ok.status, 200);
  } finally {
    await srv.close();
  }
});
