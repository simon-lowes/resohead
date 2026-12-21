// node --test site/server.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Readable } from 'node:stream';
import { mkdtemp, writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAppServer,
  createRateLimiter,
  getClientIp,
  isPrivateIp,
  SECURITY_HEADERS,
} from './server.mjs';

async function startServer(opts = {}) {
  const server = createAppServer({ sweepIntervalMs: 0, ...opts });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const close = () => new Promise(resolve => server.close(resolve));
  return { server, port, baseUrl, close };
}

function rawHttpRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', c => chunks.push(c));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

function assertSecurityHeaders(headers) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    const actual = typeof headers.get === 'function' ? headers.get(k) : headers[k.toLowerCase()];
    assert.equal(actual, v, `expected header ${k}`);
  }
}

async function makeTempFixtures() {
  const root = await mkdtemp(join(tmpdir(), 'resohead-test-'));
  const publicDir = join(root, 'public');
  const dataDir = join(root, 'data');
  await mkdir(join(publicDir, 'sub'), { recursive: true });
  await writeFile(join(publicDir, 'index.html'), '<h1>Home</h1>');
  await writeFile(join(publicDir, '404.html'), '<h1>Missing</h1>');
  await writeFile(join(publicDir, 'sub', 'index.html'), '<h1>Sub</h1>');
  await writeFile(join(publicDir, 'sample.txt'), '0123456789abcdef');
  return { root, publicDir, dataDir, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('H-1: malformed URL (GET //:80) returns 400 with security headers and does not crash server', async () => {
  const fx = await makeTempFixtures();
  const app = await startServer({ publicDir: fx.publicDir, dataDir: fx.dataDir });
  try {
    const raw = await rawHttpRequest(app.port, 'GET //:80 HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.match(raw, /^HTTP\/1\.1 400 Bad Request\r\n/);
    assert.match(raw, /X-Content-Type-Options: nosniff/i);
    assert.match(raw, /Referrer-Policy: strict-origin-when-cross-origin/i);
    assert.match(raw, /Content-Security-Policy:/i);

    const raw2 = await rawHttpRequest(app.port, 'GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    assert.match(raw2, /^HTTP\/1\.1 400 Bad Request\r\n/);

    // Verify server is still healthy after malformed requests.
    const health = await fetch(`${app.baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  } finally {
    await app.close();
    await fx.cleanup();
  }
});

test('H-2: getClientIp resists CF-Connecting-IP and leftmost X-Forwarded-For spoofing', () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:172.18.0.2'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('192.168.1.10'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('203.0.113.5'), false);
  assert.equal(isPrivateIp('100.64.0.1'), false);

  // Direct public peer: ignore all forwarded headers even if trustProxy=cloudflare.
  assert.equal(getClientIp({
    socket: { remoteAddress: '198.51.100.10' },
    headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' },
  }, ''), '198.51.100.10');
  assert.equal(getClientIp({
    socket: { remoteAddress: '198.51.100.10' },
    headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' },
  }, 'cloudflare'), '198.51.100.10');

  // Private proxy peer (e.g. Traefik in Docker): ignore CF-Connecting-IP by default,
  // and take right-most untrusted IP in X-Forwarded-For.
  assert.equal(getClientIp({
    socket: { remoteAddress: '::ffff:172.18.0.2' },
    headers: {
      'cf-connecting-ip': '9.9.9.9',
      'x-forwarded-for': '1.1.1.1, 203.0.113.5',
    },
  }, ''), '203.0.113.5');

  // Multi-hop private proxies behind Traefik: skip trailing private hops.
  assert.equal(getClientIp({
    socket: { remoteAddress: '172.18.0.2' },
    headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.5, 10.0.0.4' },
  }, ''), '203.0.113.5');

  // Explicit TRUST_PROXY=cloudflare trusts valid CF-Connecting-IP from private proxy.
  assert.equal(getClientIp({
    socket: { remoteAddress: '172.18.0.2' },
    headers: { 'cf-connecting-ip': '203.0.113.77', 'x-forwarded-for': '1.1.1.1, 104.16.0.1' },
  }, 'cloudflare'), '203.0.113.77');

  // Explicit TRUST_PROXY=none ignores forwarded headers even from loopback/private peers.
  assert.equal(getClientIp({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '203.0.113.5' },
  }, 'none'), '127.0.0.1');

  // Malformed right-most XFF or all-private XFF falls back to remoteAddress.
  assert.equal(getClientIp({
    socket: { remoteAddress: '172.18.0.2' },
    headers: { 'x-forwarded-for': '203.0.113.5, not-an-ip' },
  }, ''), '172.18.0.2');
  assert.equal(getClientIp({
    socket: { remoteAddress: '172.18.0.2' },
    headers: { 'x-forwarded-for': '10.0.0.1, 192.168.1.2' },
  }, ''), '172.18.0.2');
});

test('H-2: rateLimiter caps Map size, evicts expired/oldest keys, and does not grow arrays when blocked', () => {
  let clock = 1_000_000;
  const limiter = createRateLimiter({ windowMs: 10_000, maxRequests: 5, maxKeys: 3, now: () => clock });

  // 5 allowed, 6th..10th blocked without pushing extra timestamps.
  for (let i = 0; i < 5; i++) assert.equal(limiter.isRateLimited('1.1.1.1'), false);
  for (let i = 0; i < 5; i++) assert.equal(limiter.isRateLimited('1.1.1.1'), true);
  assert.equal(limiter.entries.get('1.1.1.1').length, 5);

  // Advance slightly (still in window) and verify blocked retries do NOT extend lockout.
  clock += 5_000;
  assert.equal(limiter.isRateLimited('1.1.1.1'), true);
  clock += 5_000; // now 10_000ms past original 5 requests -> unblocked!
  assert.equal(limiter.isRateLimited('1.1.1.1'), false);

  // Cap enforcement & oldest-entry eviction.
  limiter.isRateLimited('2.2.2.2');
  limiter.isRateLimited('3.3.3.3');
  assert.equal(limiter.size, 3);
  limiter.isRateLimited('4.4.4.4'); // evicts oldest ('1.1.1.1')
  assert.equal(limiter.size, 3);
  assert.equal(limiter.entries.has('1.1.1.1'), false);
  assert.equal(limiter.entries.has('4.4.4.4'), true);

  // Sweep removes expired keys.
  clock += 20_000;
  limiter.sweep();
  assert.equal(limiter.size, 0);
});

test('H-2: rotating spoofed CF-Connecting-IP and leftmost XFF cannot bypass contact rate limit', async () => {
  const fx = await makeTempFixtures();
  const app = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    checkSpamImpl: async () => null,
  });
  try {
    const postContact = async i => {
      const form = new FormData();
      form.set('contact-form-hash', '3587d612418289301922cb515a041a54fb067cb2');
      form.set('gblock-template-part-mpho-header-yourname', 'Tester');
      form.set('gblock-template-part-mpho-header-email', 'tester@example.com');
      form.set('gblock-template-part-mpho-header-message', `Hello ${i}`);
      return fetch(`${app.baseUrl}/wp-admin/admin-ajax.php?action=grunion-contact-form`, {
        method: 'POST',
        headers: {
          'CF-Connecting-IP': `198.51.100.${i}`,
          'X-Forwarded-For': `192.0.2.${i}, 203.0.113.42`,
        },
        body: form,
      });
    };

    for (let i = 1; i <= 5; i++) {
      const res = await postContact(i);
      assert.equal(res.status, 200);
    }
    const sixth = await postContact(6);
    assert.equal(sixth.status, 429);
    assertSecurityHeaders(sixth.headers);
  } finally {
    await app.close();
    await fx.cleanup();
  }
});

test('H-3: pre-open and mid-stream read errors do not crash server', async () => {
  const fx = await makeTempFixtures();

  // Case 1: pre-open ENOENT -> clean 404 with security headers.
  const enoentApp = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    createReadStreamImpl: () => {
      const s = new Readable({ read() {} });
      queueMicrotask(() => s.destroy(Object.assign(new Error('gone'), { code: 'ENOENT' })));
      return s;
    },
  });
  try {
    const res = await fetch(`${enoentApp.baseUrl}/sample.txt`);
    assert.equal(res.status, 404);
    assertSecurityHeaders(res.headers);
    const health = await fetch(`${enoentApp.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await enoentApp.close();
  }

  // Case 2: pre-open EACCES -> clean 500 with security headers.
  const eaccesApp = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    createReadStreamImpl: () => {
      const s = new Readable({ read() {} });
      queueMicrotask(() => s.destroy(Object.assign(new Error('denied'), { code: 'EACCES' })));
      return s;
    },
  });
  try {
    const res = await fetch(`${eaccesApp.baseUrl}/sample.txt`);
    assert.equal(res.status, 500);
    assertSecurityHeaders(res.headers);
    const health = await fetch(`${eaccesApp.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await eaccesApp.close();
  }

  // Case 3: mid-stream error after headers sent -> destroys cleanly, server stays up.
  const midErrApp = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    createReadStreamImpl: () => {
      let pushed = false;
      const s = new Readable({
        read() {
          if (!pushed) {
            pushed = true;
            this.push('0123');
            setTimeout(() => this.destroy(new Error('disk read failure')), 10);
          }
        },
      });
      queueMicrotask(() => s.emit('open', 42));
      return s;
    },
  });
  try {
    await assert.rejects(async () => {
      const res = await fetch(`${midErrApp.baseUrl}/sample.txt`);
      await res.text();
    });
    const health = await fetch(`${midErrApp.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await midErrApp.close();
    await fx.cleanup();
  }
});

test('H-3: early client disconnect destroys underlying read stream', async () => {
  const fx = await makeTempFixtures();
  let streamDestroyed;
  const destroyedPromise = new Promise(resolve => { streamDestroyed = resolve; });

  const app = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    createReadStreamImpl: () => {
      let sentFirst = false;
      const s = new Readable({
        read() {
          if (!sentFirst) {
            sentFirst = true;
            this.push('0123');
          }
          // Stall to simulate a slow/large file transfer while client disconnects.
        },
      });
      s.on('close', () => streamDestroyed(true));
      queueMicrotask(() => s.emit('open', 99));
      return s;
    },
  });

  try {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: '127.0.0.1', port: app.port }, () => {
        socket.write('GET /sample.txt HTTP/1.1\r\nHost: localhost\r\n\r\n');
      });
      socket.once('data', () => {
        socket.destroy(); // abort mid-transfer
        resolve();
      });
      socket.on('error', reject);
    });

    const closed = await Promise.race([
      destroyedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('stream was not destroyed on disconnect')), 2000)),
    ]);
    assert.equal(closed, true);

    const health = await fetch(`${app.baseUrl}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    await app.close();
    await fx.cleanup();
  }
});

test('M-1: blank Message still triggers checkSpam, caps name length, and suppresses email on spam verdict', async () => {
  const fx = await makeTempFixtures();
  let spamCalledWith = null;
  let resendCalled = false;

  const app = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    resendApiKey: 'test-key',
    contactTo: 'owner@example.com',
    contactFrom: 'site@example.com',
    checkSpamImpl: async fields => {
      spamCalledWith = fields;
      return { spam: true, why: 'sales pitch', answers: {}, brief: null };
    },
    fetchImpl: async () => {
      resendCalled = true;
      return { ok: true, status: 200, text: async () => '' };
    },
  });

  try {
    const longSpamName = 'SEO OFFER '.repeat(40); // 400 chars
    const form = new FormData();
    form.set('contact-form-hash', '3587d612418289301922cb515a041a54fb067cb2');
    form.set('gblock-template-part-mpho-header-yourname', longSpamName);
    form.set('gblock-template-part-mpho-header-email', 'spammer@example.com');
    form.set('gblock-template-part-mpho-header-message', '');

    const res = await fetch(`${app.baseUrl}/wp-admin/admin-ajax.php?action=grunion-contact-form`, {
      method: 'POST',
      body: form,
    });
    assert.equal(res.status, 200);
    assert.ok(spamCalledWith, 'checkSpam must be called even when Message is blank');
    const nameField = spamCalledWith.find(f => f.label === 'Your name');
    assert.equal(nameField.value.length, 200);
    assert.equal(resendCalled, false, 'spam verdict should not trigger email');

    const savedLine = await readFile(join(fx.dataDir, 'submissions.jsonl'), 'utf8');
    const saved = JSON.parse(savedLine.trim());
    assert.equal(saved.spam.spam, true);

    // Non-string File upload in text field is rejected cleanly.
    const badForm = new FormData();
    badForm.set('contact-form-hash', '3587d612418289301922cb515a041a54fb067cb2');
    badForm.set('gblock-template-part-mpho-header-yourname', new File(['abc'], 'x.txt'));
    badForm.set('gblock-template-part-mpho-header-email', 'a@example.com');
    const badRes = await fetch(`${app.baseUrl}/wp-admin/admin-ajax.php?action=grunion-contact-form`, {
      method: 'POST',
      body: badForm,
    });
    assert.equal(badRes.status, 400);
  } finally {
    await app.close();
    await fx.cleanup();
  }
});

test('M-2: SECURITY_HEADERS applied consistently on 200, 206, 301, 400, 404, 405, and 500 responses', async () => {
  const fx = await makeTempFixtures();
  const app = await startServer({ publicDir: fx.publicDir, dataDir: fx.dataDir });

  try {
    // 200 OK
    const ok = await fetch(`${app.baseUrl}/`);
    assert.equal(ok.status, 200);
    assertSecurityHeaders(ok.headers);
    const csp = ok.headers.get('content-security-policy');
    assert.match(csp, /https:\/\/www\.youtube\.com/);
    assert.match(csp, /https:\/\/player\.vimeo\.com/);
    assert.match(csp, /https:\/\/w\.soundcloud\.com/);

    // 206 Partial Content
    const partial = await fetch(`${app.baseUrl}/sample.txt`, { headers: { Range: 'bytes=0-3' } });
    assert.equal(partial.status, 206);
    assert.equal(await partial.text(), '0123');
    assertSecurityHeaders(partial.headers);

    // 301 Redirect
    const redirect = await fetch(`${app.baseUrl}/sub`, { redirect: 'manual' });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.headers.get('location'), '/sub/');
    assertSecurityHeaders(redirect.headers);

    // 400 Bad Request on admin-ajax
    const badAjax = await fetch(`${app.baseUrl}/wp-admin/admin-ajax.php`);
    assert.equal(badAjax.status, 400);
    assertSecurityHeaders(badAjax.headers);

    // 404 Not Found
    const missing = await fetch(`${app.baseUrl}/does-not-exist`);
    assert.equal(missing.status, 404);
    assertSecurityHeaders(missing.headers);

    // 405 Method Not Allowed
    const notAllowed = await fetch(`${app.baseUrl}/`, { method: 'DELETE' });
    assert.equal(notAllowed.status, 405);
    assert.equal(notAllowed.headers.get('allow'), 'GET, HEAD');
    assertSecurityHeaders(notAllowed.headers);
  } finally {
    await app.close();
  }

  // 404 fallback when 404.html is absent
  const emptyPublic = await mkdtemp(join(tmpdir(), 'resohead-empty-'));
  const appNo404 = await startServer({ publicDir: emptyPublic, dataDir: fx.dataDir });
  try {
    const missing = await fetch(`${appNo404.baseUrl}/nope`);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), 'Not Found');
    assertSecurityHeaders(missing.headers);
  } finally {
    await appNo404.close();
    await rm(emptyPublic, { recursive: true, force: true });
  }

  // 500 Internal Server Error when handler throws unexpectedly
  const boomApp = await startServer({
    publicDir: fx.publicDir,
    dataDir: fx.dataDir,
    checkSpamImpl: async () => { throw new Error('unexpected failure'); },
  });
  try {
    const form = new FormData();
    form.set('contact-form-hash', '3587d612418289301922cb515a041a54fb067cb2');
    form.set('gblock-template-part-mpho-header-yourname', 'Alice');
    form.set('gblock-template-part-mpho-header-email', 'alice@example.com');
    form.set('gblock-template-part-mpho-header-message', 'Hi');
    const errRes = await fetch(`${boomApp.baseUrl}/wp-admin/admin-ajax.php?action=grunion-contact-form`, {
      method: 'POST',
      body: form,
    });
    assert.equal(errRes.status, 500);
    assertSecurityHeaders(errRes.headers);
  } finally {
    await boomApp.close();
    await fx.cleanup();
  }
});
