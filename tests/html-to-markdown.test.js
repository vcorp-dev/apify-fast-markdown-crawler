import test from 'node:test';
import assert from 'node:assert/strict';
import {
  htmlToMarkdown,
  decodeEntities,
  normalizeMarkdown,
  detectChallengeOrSpa,
  countWords,
} from '../src/html-to-markdown.js';

test('decodeEntities decodes named, decimal, hex, and rejects malformed entities safely', () => {
  assert.equal(decodeEntities('A &amp; B &lt;tag&gt; &quot;hi&quot; &#39;ok&#39;'), 'A & B <tag> "hi" \'ok\'');
  assert.equal(decodeEntities('dash&mdash;and&ndash;nbsp&nbsp;end'), 'dash\u2014and\u2013nbsp end');
  assert.equal(decodeEntities('&#65;&#x42;&#x2019;'), 'AB\u2019');
  assert.equal(decodeEntities('bare & ampersand &unknown; &#99999999;'), 'bare & ampersand &unknown; ');
});

test('htmlToMarkdown strips noise chrome, cookie banners, SVGs, scripts, styles while preserving content & links', () => {
  const html = `
    <!doctype html>
    <html lang="en">
      <head>
        <title>API Reference | Docs</title>
        <meta name="description" content="Complete REST API docs for developers.">
        <meta name="author" content="VCorp Labs">
        <meta property="article:published_time" content="2026-06-01T12:00:00Z">
        <link rel="canonical" href="/docs/api">
        <style>.hidden{display:none}</style>
        <script>window.__INIT__ = 1;</script>
      </head>
      <body>
        <header><a href="/home">Brand</a><nav><a href="/docs/intro">Intro</a><a href="/docs/auth">Auth</a></nav></header>
        <div class="cookie-banner">We use cookies to track you. <button>Accept</button></div>
        <aside class="sidebar"><a href="/docs/sidebar-link">Sidebar Link</a></aside>
        <main>
          <h1>API Reference <a href="#api-reference">#</a></h1>
          <p>Use our <strong>ultra-fast</strong> and <em>reliable</em> REST endpoint with <code>Authorization: Bearer</code>.</p>
          <h2>Example</h2>
          <pre><code class="language-javascript">const res = await fetch('https://api.example.com');\nconsole.log(res.status);</code></pre>
          <p>See the <a href="/docs/quickstart">Quickstart guide</a> for more details.</p>
          <blockquote><p>Note: Rate limits apply per tenant.</p></blockquote>
          <ul>
            <li>First item</li>
            <li>Second item<ol><li>Nested one</li><li>Nested two</li></ol></li>
          </ul>
          <svg><path d="M0 0 L10 10" /><text>SVG noise</text></svg>
          <table>
            <thead><tr><th>Endpoint</th><th>Method</th><th>Price</th></tr></thead>
            <tbody>
              <tr><td>/v1/crawl</td><td>POST</td><td>$0.50 | 1k</td></tr>
            </tbody>
          </table>
        </main>
        <footer>Copyright 2026 Acme Corp</footer>
      </body>
    </html>
  `;

  const res = htmlToMarkdown(html, { baseUrl: 'https://docs.example.com/docs/api' });

  // Metadata
  assert.equal(res.metadata.title, 'API Reference | Docs');
  assert.equal(res.metadata.description, 'Complete REST API docs for developers.');
  assert.equal(res.metadata.canonical, 'https://docs.example.com/docs/api');
  assert.equal(res.metadata.lang, 'en');
  assert.equal(res.metadata.author, 'VCorp Labs');
  assert.equal(res.metadata.publishedAt, '2026-06-01T12:00:00Z');
  assert.ok(res.metadata.wordCount > 30);
  assert.ok(res.metadata.tokenEstimate > 20);
  assert.ok(res.frontmatter.startsWith('---\n'));
  assert.ok(res.frontmatter.includes('title: "API Reference | Docs"'));

  // Stripped noise
  assert.ok(!res.markdown.includes('window.__INIT__'));
  assert.ok(!res.markdown.includes('We use cookies'));
  assert.ok(!res.markdown.includes('SVG noise'));
  assert.ok(!res.markdown.includes('Copyright 2026 Acme Corp'));
  assert.ok(!res.markdown.includes('Sidebar Link'));

  // Preserved Markdown constructs
  assert.ok(res.markdown.includes('# API Reference'));
  assert.ok(res.markdown.includes('## Example'));
  assert.ok(res.markdown.includes('**ultra-fast**'));
  assert.ok(res.markdown.includes('*reliable*'));
  assert.ok(res.markdown.includes('`Authorization: Bearer`'));
  assert.ok(res.markdown.includes('```javascript\nconst res = await fetch'));
  assert.ok(res.markdown.includes('[Quickstart guide](https://docs.example.com/docs/quickstart)'));
  assert.ok(res.markdown.includes('> Note: Rate limits apply per tenant.'));
  assert.ok(res.markdown.includes('- First item'));
  assert.ok(res.markdown.includes('1. Nested one'));
  assert.ok(res.markdown.includes('| Endpoint | Method | Price |'));
  assert.ok(res.markdown.includes('| --- | --- | --- |'));
  assert.ok(res.markdown.includes('| /v1/crawl | POST | $0.50 \\| 1k |'));

  // Sidebar / nav links MUST still be discovered for docs crawling!
  assert.ok(res.discoveredLinks.includes('https://docs.example.com/docs/intro'));
  assert.ok(res.discoveredLinks.includes('https://docs.example.com/docs/auth'));
  assert.ok(res.discoveredLinks.includes('https://docs.example.com/docs/sidebar-link'));
  assert.ok(res.discoveredLinks.includes('https://docs.example.com/docs/quickstart'));

  // Hash & block status
  assert.equal(res.blockReason, null);
  assert.match(res.contentHash, /^[0-9a-f]{64}$/);
});

test('code fences automatically expand backticks when code contains triple backticks', () => {
  const html = `<main><pre><code class="language-md">Here is a fence:\n\`\`\`js\nconst x = 1;\n\`\`\`</code></pre></main>`;
  const res = htmlToMarkdown(html);
  assert.ok(res.markdown.includes('````md\n'));
  assert.ok(res.markdown.includes('\n````'));
});

test('javascript:, vbscript:, and data: links are neutralized cleanly', () => {
  const html = `<main><p><a href="javascript:alert(1)">Click</a> and <a href="data:text/html,hi">Data</a> and <a href="https://safe.example/ok">Safe</a></p></main>`;
  const res = htmlToMarkdown(html, { baseUrl: 'https://example.com/' });
  assert.ok(!res.markdown.includes('javascript:'));
  assert.ok(!res.markdown.includes('data:'));
  assert.ok(res.markdown.includes('[Safe](https://safe.example/ok)'));
  assert.equal(res.discoveredLinks.length, 1);
  assert.equal(res.discoveredLinks[0], 'https://safe.example/ok');
});

test('detectChallengeOrSpa identifies Cloudflare 200 challenge and empty JS SPA shell', () => {
  const cfHtml = `
    <html><head><title>Just a moment...</title></head>
    <body><div id="cf-browser-verification">Enable JavaScript and cookies to continue</div>
    <script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body></html>
  `;
  const cfRes = htmlToMarkdown(cfHtml, { httpStatus: 200, headers: { server: 'cloudflare' } });
  assert.equal(cfRes.blockReason, 'challenge_blocked');

  const spaHtml = `
    <html><head><title>My App</title></head>
    <body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>
    <script src="/assets/index.js"></script></body></html>
  `;
  const spaRes = htmlToMarkdown(spaHtml, { httpStatus: 200 });
  assert.equal(spaRes.blockReason, 'spa_empty');

  assert.equal(
    detectChallengeOrSpa({
      html: '<html><body><div id="root"><h1>Hello</h1></div></body></html>',
      markdown: 'word '.repeat(40),
      httpStatus: 200,
      scriptCount: 2,
    }),
    null,
  );
});

test('single-pass O(n) converter handles adversarial malformed HTML in linear time (no ReDoS)', () => {
  // Construct nasty inputs that destroy backtracking regex converters:
  // 1. 40,000 unclosed tags with attributes
  // 2. 40,000 nested divs / newlines
  // 3. Unclosed comment & unclosed script tag
  const evil1 = '<div a="b" '.repeat(15_000) + '<p>Real text at end</p>';
  const evil2 = '<div>'.repeat(5_000) + 'payload' + '</div>'.repeat(5_000);
  const evil3 = 'a' + '\n \t '.repeat(20_000) + 'b';
  const evil4 = '<p>before</p><!-- unclosed comment ' + 'x'.repeat(50_000);

  const t0 = performance.now();
  htmlToMarkdown(evil1);
  htmlToMarkdown(evil2);
  normalizeMarkdown(evil3);
  const r4 = htmlToMarkdown(evil4);
  const elapsed = performance.now() - t0;

  assert.ok(r4.markdown.includes('before'));
  assert.ok(elapsed < 1000, `Expected linear runtime <1000ms, got ${elapsed.toFixed(1)}ms`);
  assert.equal(countWords('one two\tthree\nfour'), 4);
});

test('P0 regression: </a end-tag DoS finishes in linear time, <main><header> preserved, Vercel/AWS WAF detected', () => {
  // O(n^2) end-tag regression check
  const evilEndTags = '</a '.repeat(20_000) + '<p>Safe</p>';
  const t0 = performance.now();
  const resEnd = htmlToMarkdown(evilEndTags);
  const elapsed = performance.now() - t0;
  assert.ok(resEnd.markdown.includes('Safe'));
  assert.ok(elapsed < 500, `Expected bounded end-tag scan <500ms, got ${elapsed.toFixed(1)}ms`);

  // <main><header> title/subtitle/author preservation
  const articleHtml = `
    <html><body>
      <header><a href="/">Top Site Chrome</a></header>
      <main>
        <header><h1>Article Title</h1><p class="subtitle">Important subtitle text here</p></header>
        <p>Main body paragraph with plenty of readable content for RAG indexing.</p>
      </main>
    </body></html>
  `;
  const artRes = htmlToMarkdown(articleHtml);
  assert.ok(!artRes.markdown.includes('Top Site Chrome'));
  assert.ok(artRes.markdown.includes('# Article Title'));
  assert.ok(artRes.markdown.includes('Important subtitle text here'));
  assert.ok(artRes.markdown.includes('Main body paragraph'));

  // Vercel Security Checkpoint & AWS WAF challenge detection
  assert.equal(
    detectChallengeOrSpa({
      html: '<html><body>Checking browser...</body></html>',
      markdown: 'Checking browser',
      httpStatus: 429,
      headers: { 'x-vercel-mitigated': 'challenge' },
    }),
    'challenge_blocked',
  );
  assert.equal(
    detectChallengeOrSpa({
      html: '<html><title>Vercel Security Checkpoint</title><body>Verifying</body></html>',
      markdown: 'Verifying',
      httpStatus: 200,
    }),
    'challenge_blocked',
  );
  assert.equal(
    detectChallengeOrSpa({
      html: '<html><body><script>window.gokuProps={};</script></body></html>',
      markdown: '',
      httpStatus: 202,
      headers: { 'x-amzn-waf-action': 'challenge' },
    }),
    'challenge_blocked',
  );
});
