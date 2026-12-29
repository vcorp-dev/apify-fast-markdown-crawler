import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  dedupUrlKey,
  normalizeStartUrls,
  matchGlob,
  matchesUrlFilters,
  parseSitemapXml,
  parseLlmsTxt,
  isSkippableAssetUrl,
} from '../src/discovery.js';
import { chunkMarkdownForRag, normalizeChunkOptions } from '../src/chunker.js';

test('normalizeUrl preserves trailing slash while dedupUrlKey strips it; strips hash and tracking params', () => {
  assert.equal(
    normalizeUrl('HTTPS://Docs.Example.COM/guide/intro/?utm_source=x&b=2&a=1&fbclid=abc#section'),
    'https://docs.example.com/guide/intro/?a=1&b=2',
  );
  assert.equal(
    dedupUrlKey('https://docs.example.com/guide/intro/?a=1&b=2'),
    'https://docs.example.com/guide/intro?a=1&b=2',
  );
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl('https://user:pass@example.com/'), null);
  assert.equal(normalizeUrl('/docs/start', 'https://hono.dev/'), 'https://hono.dev/docs/start');
});

test('normalizeStartUrls supports both string URLs and Apify { url } objects', () => {
  const list = normalizeStartUrls([
    'https://example.com/a',
    { url: 'https://example.com/b' },
    { url: 'https://example.com/a/' },
    'invalid',
    null,
  ]);
  assert.deepEqual(list, ['https://example.com/a', 'https://example.com/b']);
});

test('matchGlob handles wildcards safely without ReDoS', () => {
  assert.equal(matchGlob('https://docs.example.com/docs/**', 'https://docs.example.com/docs/v2/api'), true);
  assert.equal(matchGlob('https://docs.example.com/docs/**', 'https://docs.example.com/blog/post'), false);
  assert.equal(matchGlob('**/api/v?.html', 'https://x.com/docs/api/v2.html'), true);
  assert.equal(matchesUrlFilters('https://a.com/docs/changelog/2026', ['https://a.com/docs/**'], ['**/changelog/**']), false);
  assert.equal(matchesUrlFilters('https://a.com/docs/guide', ['https://a.com/docs/**'], ['**/changelog/**']), true);

  // Classic ReDoS torture input for naive wildcard regexes
  const evilPattern = 'a*a*a*a*a*a*a*a*a*a*a*a*b';
  const evilText = 'a'.repeat(5000);
  const t0 = performance.now();
  assert.equal(matchGlob(evilPattern, evilText), false);
  assert.ok(performance.now() - t0 < 200, 'Glob matcher must not catastrophically backtrack');
});

test('parseSitemapXml parses urlset, CDATA, and sitemapindex safely', () => {
  const urlset = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://docs.example.com/a</loc></url>
      <url><loc><![CDATA[https://docs.example.com/b?x=1&amp;y=2]]></loc></url>
    </urlset>`;
  const p1 = parseSitemapXml(urlset, 'https://docs.example.com');
  assert.equal(p1.isIndex, false);
  assert.deepEqual(p1.urls, ['https://docs.example.com/a', 'https://docs.example.com/b?x=1&y=2']);

  const index = `<sitemapindex><sitemap><loc>https://docs.example.com/sitemap-docs.xml</loc></sitemap></sitemapindex>`;
  const p2 = parseSitemapXml(index, 'https://docs.example.com');
  assert.equal(p2.isIndex, true);
  assert.deepEqual(p2.childSitemaps, ['https://docs.example.com/sitemap-docs.xml']);

  // P1 regression: <sitemapindex> inside comment or URL must NOT trigger isIndex
  const commented = `<?xml version="1.0"?>
    <!-- not a <sitemapindex> file -->
    <urlset><url><loc>https://docs.example.com/blog/sitemapindex-explained</loc></url></urlset>`;
  const p3 = parseSitemapXml(commented, 'https://docs.example.com');
  assert.equal(p3.isIndex, false);
  assert.deepEqual(p3.urls, ['https://docs.example.com/blog/sitemapindex-explained']);
  assert.deepEqual(p3.childSitemaps, []);
});

test('P0 regression: parseLlmsTxt bounded scan prevents O(n^2) CPU DoS on repeated brackets', () => {
  const evil = '['.repeat(20_000) + ' [ok](https://example.com/doc)';
  const t0 = performance.now();
  const parsed = parseLlmsTxt(evil, 'https://example.com');
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 500, `Expected bounded parseLlmsTxt <500ms, got ${elapsed.toFixed(1)}ms`);
  assert.deepEqual(parsed.urls, ['https://example.com/doc']);
});

test('parseLlmsTxt extracts markdown links and bare URLs cleanly', () => {
  const txt = `# Acme Docs
> Fast API docs for AI agents.

## Guides
- [Quickstart](/docs/quickstart "Start here")
- [API Reference](https://docs.example.com/api)
- Also see https://docs.example.com/sdk.
`;
  const parsed = parseLlmsTxt(txt, 'https://docs.example.com');
  assert.deepEqual(parsed.urls, [
    'https://docs.example.com/docs/quickstart',
    'https://docs.example.com/api',
    'https://docs.example.com/sdk',
  ]);
  assert.equal(parsed.links[0].title, 'Quickstart');
  assert.equal(parsed.links[1].title, 'API Reference');
});

test('isSkippableAssetUrl skips binaries and allows HTML/docs routes', () => {
  assert.equal(isSkippableAssetUrl('https://example.com/report.pdf'), true);
  assert.equal(isSkippableAssetUrl('https://example.com/assets/logo.png'), true);
  assert.equal(isSkippableAssetUrl('https://example.com/docs/v1.0/intro'), false);
  assert.equal(isSkippableAssetUrl('https://example.com/llms.txt'), false);
});

test('chunkMarkdownForRag splits by headings with overlap, token estimates, and SHA-256 hashes', () => {
  const para = 'Fast HTTP markdown crawling delivers clean structured text for vector databases. ';
  const md = [
    '# Introduction',
    para.repeat(8),
    '## Installation',
    'Run `npm install` to set up dependencies. ' + para.repeat(12),
  ].join('\n\n');

  const opts = normalizeChunkOptions({ chunkChars: 400, overlapChars: 500 });
  assert.equal(opts.chunkChars, 400);
  assert.equal(opts.overlapChars, 399);

  const chunks = chunkMarkdownForRag(md, { chunkChars: 400, overlapChars: 60 });
  assert.ok(chunks.length >= 4);
  for (let i = 0; i < chunks.length; i++) {
    assert.equal(chunks[i].index, i);
    assert.ok(chunks[i].charCount > 0 && chunks[i].charCount <= 420);
    assert.equal(chunks[i].tokenEstimate, Math.ceil(chunks[i].charCount / 4));
    assert.match(chunks[i].hash, /^[0-9a-f]{64}$/);
  }
  assert.equal(chunks[0].heading, 'Introduction');
  assert.ok(chunks.some((c) => c.heading === 'Installation'));
});
