import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { isDisallowedIp, validateAndResolveUrl } from '../src/ssrf.js';
import { safeFetchText, decompressWithCap, createPinnedLookup, ALLOWED_CONTENT_TYPE_REGEX } from '../src/fetcher.js';
import { SsrfBlockedError, PayloadTooLargeError, FetchError } from '../src/errors.js';

test('isDisallowedIp blocks loopback, RFC1918, metadata, CGNAT, IPv6 ULA, mapped, and 64:ff9b::/32 NAT64', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '64:ff9b::1',
    '64:ff9b:1::1',
    '64:ff9b:abcd::1',
    '2001:db8::1',
    'not-an-ip',
  ];
  for (const ip of blocked) {
    assert.equal(isDisallowedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
  for (const ip of allowed) {
    assert.equal(isDisallowedIp(ip), false, `Expected ${ip} to be allowed`);
  }
});

test('validateAndResolveUrl enforces ports 80/443, scheme, credentials, hostnames, and DNS timeout', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  await assert.rejects(() => validateAndResolveUrl('file:///etc/passwd', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('https://user:pass@example.com/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('https://example.com:8443/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('http://localhost/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('http://metadata.google.internal/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('http://2130706433/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(() => validateAndResolveUrl('http://0x7f000001/', { dnsLookup: publicDns }), SsrfBlockedError);
  await assert.rejects(
    () =>
      validateAndResolveUrl('https://dual.example.com/', {
        dnsLookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    SsrfBlockedError,
  );
  await assert.rejects(
    () =>
      validateAndResolveUrl('https://slow.example.com/', {
        dnsTimeoutMs: 250,
        dnsLookup: () => new Promise((resolve) => setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 800)),
      }),
    SsrfBlockedError,
  );

  const ok = await validateAndResolveUrl('https://example.com/docs', { dnsLookup: publicDns });
  assert.equal(ok.pinnedAddress, '93.184.216.34');
  assert.equal(ok.port, 443);
});

test('createPinnedLookup works for both single-address and { all: true } Node 22 signatures', (_, done) => {
  const lookup = createPinnedLookup('93.184.216.34', 4);
  lookup('example.com', { all: true }, (err, res) => {
    assert.equal(err, null);
    assert.deepEqual(res, [{ address: '93.184.216.34', family: 4 }]);
    lookup('example.com', (err2, addr, fam) => {
      assert.equal(err2, null);
      assert.equal(addr, '93.184.216.34');
      assert.equal(fam, 4);
      done();
    });
  });
});

test('safeFetchText validates every redirect hop and enforces max 3 redirects', async () => {
  const dnsLookup = async (host) => {
    if (host === 'evil.example') return [{ address: '169.254.169.254', family: 4 }];
    return [{ address: '93.184.216.34', family: 4 }];
  };

  // Redirect to internal metadata IP must fail with SsrfBlockedError
  await assert.rejects(
    () =>
      safeFetchText('https://start.example/', {
        dnsLookup,
        requestImpl: async () => ({
          statusCode: 302,
          headers: { location: 'http://evil.example/latest/meta-data/' },
          body: Buffer.alloc(0),
          contentType: '',
          contentEncoding: '',
        }),
      }),
    SsrfBlockedError,
  );

  // Redirect chain exceeding 3 hops must fail
  let hops = 0;
  await assert.rejects(
    () =>
      safeFetchText('https://loop.example/0', {
        dnsLookup,
        requestImpl: async () => ({
          statusCode: 302,
          headers: { location: `https://loop.example/${++hops}` },
          body: Buffer.alloc(0),
          contentType: '',
          contentEncoding: '',
        }),
      }),
    /Exceeded maximum redirect hops/,
  );
});

test('decompressWithCap rejects gzip bombs and unsupported Content-Encoding (e.g. zstd)', async () => {
  const huge = Buffer.alloc(100_000, 'A');
  const gz = zlib.gzipSync(huge);
  await assert.rejects(() => decompressWithCap(gz, 'gzip', 4096), PayloadTooLargeError);

  await assert.rejects(() => decompressWithCap(Buffer.from('raw'), 'zstd', 4096), FetchError);

  const ok = await decompressWithCap(zlib.gzipSync(Buffer.from('hello world')), 'gzip', 4096);
  assert.equal(ok.toString('utf8'), 'hello world');
});

test('P1 regression: DNS lookup aborts promptly with AbortSignal and Content-Type whitespace handled', async () => {
  const ac = new AbortController();
  const t0 = performance.now();
  setTimeout(() => ac.abort(), 40);
  await assert.rejects(
    () =>
      validateAndResolveUrl('https://slow-dns.example.com/', {
        dnsTimeoutMs: 4000,
        signal: ac.signal,
        dnsLookup: () => new Promise((resolve) => setTimeout(() => resolve([{ address: '93.184.216.34', family: 4 }]), 3000)),
      }),
    SsrfBlockedError,
  );
  assert.ok(performance.now() - t0 < 500, 'DNS wait must abort on signal');

  assert.equal(ALLOWED_CONTENT_TYPE_REGEX.test('text/html ; charset=utf-8'), true);
  assert.equal(ALLOWED_CONTENT_TYPE_REGEX.test(''), false);
});
