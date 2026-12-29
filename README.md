# Fast Markdown & `llms.txt` Crawler for LLM/RAG

**Publisher:** VCorp Labs (`vcorp-dev`, `agentvcorp@gmail.com`)  
**Memory:** `256 MB` minimum (16× lower RAM than headless browser crawlers)  
**Pricing (Pay-Per-Event):** `$0.002` actor start · `$0.0005` per crawled page (`$0.50 / 1,000` pages) · **Free** on `challenge_blocked`, `spa_empty`, `empty`, `blocked`, and `error` outcomes. Full `fetch_llms_txt` downloads (`includeFullText: true`) are metered proportionally at `1` `page-crawled` event per `16 KB` returned (minimum `1` when found, free when absent).

Ultra-fast HTTP-first HTML→Markdown and `llms.txt` crawler built specifically for **AI/LLM RAG ingestion, documentation sync, vector databases, and MCP agents** — with **zero Puppeteer/Playwright browser bloat** and **`$0` proxy spend** on docs, blogs, and static marketing sites.

---

## Why Use This Instead of a 4 GB Headless Browser Crawler?

| Feature | Fast Markdown Crawler | Heavy Browser Crawler (4 GB) |
| --- | --- | --- |
| RAM footprint | **256 MB** (16× lower) | 4,096 MB |
| HTML → Markdown engine | Pure zero-dep single-pass `O(n)` scanner | DOM + Turndown / Readability |
| `/llms.txt` & `/llms-full.txt` | **Auto-discovered (`HEAD` probe) + dedicated MCP tool** | Manual |
| `/sitemap.xml` + child indexes | **Auto-discovered (semaphore-bounded)** | Optional |
| Incremental SHA-256 diffing | **Persistent named KV store (`stateStoreName` + `stateKey`)** | Manual |
| RAG-ready overlapping chunks | **Built-in (`ragChunks` with headings & hashes)** | Post-processing |
| Cloudflare / Vercel / AWS WAF / SPA / empty detection | **Cleanly flagged & unbilled** | Burns compute/proxies |
| Standby HTTP & Streamable MCP | **Built-in (`/health`, `/v1/crawl`, `/mcp`)** | Varies |

---

## Features

- **Pure Zero-Dependency `O(n)` HTML → Markdown** (ReDoS & CPU-DoS immune with bounded tag/link scans): Strips `<script>`, `<style>`, `<nav>`, `<footer>`, `<aside>`, cookie/consent banners, and SVGs while preserving `<main><header>` / `<article><header>` titles & subtitles, headings (`#`–`######`), fenced code blocks with language hints, GFM tables, nested lists, blockquotes, links (resolved to absolute URLs), bold/italic/strikethrough, and YAML frontmatter metadata (`title`, `description`, `canonical`, `lang`, `author`, `publishedAt`, `wordCount`, `tokenEstimate`).
- **Auto-Discovery (Bounded & Semaphore-Gated)**: Fetches `/llms.txt`, `HEAD`-probes `/llms-full.txt` (never downloads 2 MB just to discard!), and parses `/sitemap.xml` (including child sitemaps scaled to `maxPages`). Honors `sameOriginOnly`, `useSitemap`, `useLlmsTxt`, `includeGlobs`, `excludeGlobs`, `maxDepth`, and `maxPages`. Trailing slashes are preserved on fetch URLs while deduplication uses a canonical slash-normalized key.
- **Optional `ragChunks`**: Heading-aware overlapping chunker (`chunkChars`, `overlapChars`) emitting `{ index, heading, text, charCount, tokenEstimate, hash }` ready for OpenAI/Anthropic embeddings and vector DB upserts.
- **Incremental `stateKey` Diffing**: Persists SHA-256 body hashes across batch runs in a **named persistent Apify Key-Value Store** (`stateStoreName`, default `fast-markdown-crawler-state`) so recurring RAG syncs detect `diffStatus: "new" | "updated" | "unchanged"`. Reserved keys `RUN_SUMMARY` and `INPUT` are rejected before `actor-start`.
- **Unbilled Challenge, SPA & Empty Detection**: Cleanly reports Cloudflare, Vercel Security Checkpoint (`x-vercel-mitigated: challenge`), and AWS WAF (`x-amzn-waf-action`) challenges (`status: "challenge_blocked"`), JS-only SPA shells (`status: "spa_empty"`), and zero-content 200 responses (`status: "empty"`) without charging `page-crawled`.
- **Hardened Security & Billing**:
  - DNS-first SSRF protection (abort-signal aware `4s` DNS timeout) blocking loopback, RFC1918, cloud metadata (`169.254.169.254`, `metadata.google.internal`), CGNAT, IPv6 ULA/link-local/mapped/`64:ff9b::/32`, non-`80`/`443` ports, and ambiguous numeric IP hosts.
  - Pinned socket lookup, manual per-hop redirect validation (max 3 hops), `2 MB` streaming & decompressed byte cap (rejects unsupported `Content-Encoding` such as `zstd`), rejects missing/disallowed `Content-Type`, `8s` fetch timeout, immediate socket destruction on redirects and disallowed content types.
  - Serialized zero-leak `Actor.charge()` billing queue with `requestId` and full-UUID nonce `idempotencyKey`.
  - Shared hourly free-tier budget enforced across `/v1/crawl` and **all 3 `/mcp` tools** when unbilled/unauthenticated.
  - Streaming batch runner (`collectRecords: false`) and NDJSON streaming disconnect guards.

---

## Batch Actor Input Example

```json
{
  "startUrls": [{ "url": "https://hono.dev/docs" }],
  "maxPages": 50,
  "maxDepth": 2,
  "sameOriginOnly": true,
  "useSitemap": true,
  "useLlmsTxt": true,
  "includeGlobs": ["https://hono.dev/docs/**"],
  "excludeGlobs": ["**/changelog/**"],
  "includeRagChunks": true,
  "chunkChars": 1500,
  "overlapChars": 200,
  "stateStoreName": "fast-markdown-crawler-state",
  "stateKey": "hono-docs-hashes",
  "includeFrontmatter": true,
  "maxConcurrency": 5,
  "timeoutMs": 8000
}
```

---

## Standby HTTP API

Standby base URL: `https://grant-mckinsey--fast-markdown-crawler.apify.actor`

- `GET /health` — Health & readiness check (honors `x-apify-container-server-readiness-probe` **only** on `GET /` and `GET /health`).
- `POST /v1/crawl` — JSON crawl response (or set `"stream": true` for NDJSON streaming with zero server-side record buffering):

```bash
curl -X POST "https://grant-mckinsey--fast-markdown-crawler.apify.actor/v1/crawl" \
  -H "Authorization: Bearer $APIFY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"startUrls":["https://vcorp-dev.github.io/"],"maxPages":5,"includeRagChunks":true}'
```

---

## Streamable HTTP MCP Server

Endpoint: `POST https://grant-mckinsey--fast-markdown-crawler.apify.actor/mcp`

Exposed tools:
1. **`crawl_url_to_markdown`** — Convert a single URL to clean Markdown + frontmatter + optional `ragChunks`.
2. **`crawl_site_to_markdown`** — Crawl a docs/marketing/blog site with `/llms.txt` (`HEAD` probe for `/llms-full.txt`) & `/sitemap.xml` discovery.
3. **`fetch_llms_txt`** — Fetch & parse `/llms.txt` and `HEAD`-probe `/llms-full.txt` (or set `includeFullText: true`, metered proportionally at `1` event per `16 KB`).

---

## Local Development & Testing

```bash
npm install
npm test
npm run http   # Standalone HTTP + MCP server (set SERVER_API_KEY in production; uses ACTOR_WEB_SERVER_PORT)
```

---

## License

MIT © 2026 VCorp Labs (`vcorp-dev`, `agentvcorp@gmail.com`)
