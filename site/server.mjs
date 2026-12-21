// Static server for the resohead.com snapshot, plus the one dynamic bit:
// the Jetpack contact form, which posts to admin-ajax.php.
// No dependencies; Node 22+.
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, readFile, appendFile, mkdir } from 'node:fs/promises';
import { isIP } from 'node:net';
import { extname, join, normalize, dirname, resolve as resolvePath, sep } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { checkSpam } from './spam.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(HERE, 'public');
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || '/data';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const CONTACT_TO = process.env.CONTACT_TO || '';
const CONTACT_FROM = process.env.CONTACT_FROM || '';
const FORMS = JSON.parse(await readFile(join(HERE, 'forms.json'), 'utf8'));

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.ttf': 'font/ttf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.pdf': 'application/pdf', '.7z': 'application/x-7z-compressed', '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml',
};

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "frame-src https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://w.soundcloud.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; '),
};

function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (s.toLowerCase().startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (isIP(v4) === 4) s = v4;
  }
  return s;
}

export function isPrivateIp(rawIp) {
  const ip = normalizeIp(rawIp);
  const ver = isIP(ip);
  if (ver === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      a === 0
    );
  }
  if (ver === 6) {
    const lower = ip.toLowerCase();
    return (
      lower === '::1' ||
      lower === '::' ||
      /^0+:0+:0+:0+:0+:0+:0+:0*1$/.test(lower) ||
      /^f[cd][0-9a-f]{2}:/.test(lower) ||
      /^fe[89ab][0-9a-f]:/.test(lower)
    );
  }
  return false;
}

// Only trust forwarded headers when the direct socket peer is a private/loopback
// proxy (unless TRUST_PROXY=none|false|0). CF-Connecting-IP is only trusted when
// TRUST_PROXY=cloudflare. For X-Forwarded-For, take the right-most untrusted IP
// so spoofed leftmost entries cannot forge the client address.
export function getClientIp(req, trustProxy = process.env.TRUST_PROXY || '') {
  const mode = String(trustProxy).trim().toLowerCase();
  const remote = normalizeIp(req?.socket?.remoteAddress || '');
  if (mode === 'none' || mode === 'false' || mode === '0') {
    return remote;
  }
  if (!isPrivateIp(remote)) {
    return remote;
  }
  if (mode === 'cloudflare') {
    const cf = normalizeIp(String(req.headers?.['cf-connecting-ip'] || ''));
    if (isIP(cf)) return cf;
  }
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const hops = xff.split(',').map(s => normalizeIp(s));
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = hops[i];
      if (!isIP(hop)) return remote;
      if (!isPrivateIp(hop)) return hop;
    }
  }
  return remote;
}

export function createRateLimiter({
  windowMs = 10 * 60_000,
  maxRequests = 5,
  maxKeys = 10_000,
  now = Date.now,
} = {}) {
  const recent = new Map(); // ip -> [timestamps], bounded LRU

  function sweep(t = now()) {
    for (const [key, list] of recent) {
      if (list.length === 0 || t - list[list.length - 1] >= windowMs) {
        recent.delete(key);
      }
    }
  }

  function isRateLimited(ip) {
    const t = now();
    const existing = recent.get(ip);
    const list = existing ? existing.filter(ts => t - ts < windowMs) : [];
    if (list.length >= maxRequests) {
      recent.delete(ip);
      recent.set(ip, list);
      return true;
    }
    list.push(t);
    if (recent.has(ip)) {
      recent.delete(ip);
    } else if (recent.size >= maxKeys) {
      sweep(t);
      while (recent.size >= maxKeys) {
        const oldest = recent.keys().next().value;
        if (oldest === undefined) break;
        recent.delete(oldest);
      }
    }
    recent.set(ip, list);
    return false;
  }

  return {
    isRateLimited,
    sweep,
    get size() { return recent.size; },
    entries: recent,
  };
}

async function resolveFile(publicDir, urlPath) {
  let p;
  try { p = decodeURIComponent(urlPath); } catch { return null; }
  p = normalize(p).replace(/^(\.\.[/\\])+/, '');
  let file = join(publicDir, p);
  if (file !== publicDir && !file.startsWith(publicDir + sep)) return null;
  try {
    let s = await stat(file);
    if (s.isDirectory()) {
      if (!urlPath.endsWith('/')) return null;
      file = join(file, 'index.html');
      s = await stat(file);
    }
    if (!s.isFile()) return null;
    return { file, size: s.size, mtime: s.mtime };
  } catch { return null; }
}

function streamFile(req, res, file, status, responseHeaders, streamOpts, createStream) {
  const stream = createStream(file, streamOpts);
  let handled = false;

  const cleanup = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.once('close', cleanup);
  req.once('aborted', cleanup);

  const onError = err => {
    if (handled) return;
    handled = true;
    cleanup();
    if (!err || err.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    console.error('stream error:', err.message);
    try {
      if (!res.headersSent && !res.destroyed) {
        const code = err.code === 'ENOENT' ? 404 : 500;
        res.writeHead(code, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(code === 404 ? 'Not Found' : 'Internal Server Error');
      } else if (!res.destroyed) {
        res.destroy();
      }
    } catch {
      res.destroy();
    }
  };

  stream.once('error', onError);
  stream.once('open', () => {
    if (handled || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    stream.off('error', onError);
    res.writeHead(status, responseHeaders);
    pipeline(stream, res, onError);
  });
}

function sendFile(req, res, { file, size, mtime }, status = 200, createStream = createReadStream) {
  const type = TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Last-Modified': mtime.toUTCString(),
    'Accept-Ranges': 'bytes',
    // Pages may change on redeploy; everything else is versioned by path.
    'Cache-Control': type.startsWith('text/html') ? 'no-cache' : 'public, max-age=604800',
  };
  if (status === 200 && req.headers['if-modified-since'] &&
      new Date(req.headers['if-modified-since']) >= new Date(mtime.toUTCString())) {
    res.writeHead(304, headers); return res.end();
  }
  const range = status === 200 && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    if (start < 0) start = 0;
    if (start >= size || end < start) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }); return res.end();
    }
    end = Math.min(end, size - 1);
    const rangeHeaders = { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 };
    if (req.method === 'HEAD') { res.writeHead(206, rangeHeaders); return res.end(); }
    return streamFile(req, res, file, 206, rangeHeaders, { start, end }, createStream);
  }
  const fullHeaders = { ...headers, 'Content-Length': size };
  if (req.method === 'HEAD') { res.writeHead(status, fullHeaders); return res.end(); }
  return streamFile(req, res, file, status, fullHeaders, undefined, createStream);
}

function json(res, status, body) {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function createAppServer({
  publicDir = PUBLIC,
  dataDir = DATA_DIR,
  forms = FORMS,
  resendApiKey = RESEND_API_KEY,
  contactTo = CONTACT_TO,
  contactFrom = CONTACT_FROM,
  trustProxy = process.env.TRUST_PROXY || '',
  rateLimiter = createRateLimiter(),
  checkSpamImpl = checkSpam,
  fetchImpl = fetch,
  createReadStreamImpl = createReadStream,
  sweepIntervalMs = 60_000,
} = {}) {
  async function sendEmail(fields, replyTo, brief) {
    const to = contactTo.split(',').map(s => s.trim()).filter(Boolean);
    if (!resendApiKey || !to.length || !contactFrom) return false;
    const text = (brief ? brief.checklist + '\n\n' : '') + fields.map(f => `${f.label}:\n${f.value}`).join('\n\n');
    const htmlBody = (brief ? `<pre>${escapeHtml(brief.checklist)}</pre>` : '') + fields.map(f => `<p><strong>${escapeHtml(f.label)}</strong><br>${escapeHtml(f.value).replace(/\n/g, '<br>')}</p>`).join('');
    const r = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: contactFrom, to,
        subject: brief?.subject || 'New feedback received from your website',
        text, html: htmlBody, ...(replyTo ? { reply_to: replyTo } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
    return true;
  }

  // Matches what Jetpack's form script expects from admin-ajax.php.
  async function handleContact(req, res) {
    const ip = getClientIp(req, trustProxy);
    const fail = (error, status = 400) => json(res, status, { success: false, data: { error } });
    if (rateLimiter.isRateLimited(ip)) return fail('Too many messages. Please try again later.', 429);

    const ctype = req.headers['content-type'] || '';
    let form;
    try {
      const body = await new Promise((resolveBody, reject) => {
        const chunks = []; let n = 0;
        req.on('data', c => { n += c.length; if (n > 1_000_000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
        req.on('end', () => resolveBody(Buffer.concat(chunks)));
        req.on('error', reject);
      });
      form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': ctype }, body }).formData();
    } catch { return fail('Please fill out the form correctly.'); }

    const hash = form.get('contact-form-hash');
    const spec = (typeof hash === 'string' && Object.hasOwn(forms, hash)) ? forms[hash] : Object.values(forms)[0];
    if (!spec) return fail('Please fill out the form correctly.');
    // Akismet's honeypot textarea: humans never see it.
    const hp = form.get('ak_hp_textarea');
    if (typeof hp === 'string' && hp.trim()) return json(res, 200, { success: true, data: [] });

    const fields = [];
    let replyTo = '';
    for (const [name, f] of Object.entries(spec)) {
      const raw = form.get(name);
      if (raw !== null && typeof raw !== 'string') return fail('Please fill out the form correctly.');
      const maxLen = f.type === 'textarea' ? 10_000 : f.type === 'email' ? 254 : 200;
      const trimmed = (raw || '').trim();
      if (f.type === 'email' && trimmed.length > maxLen) return fail('Please enter a valid email address');
      const value = trimmed.slice(0, maxLen);
      if (f.required && !value) return fail('This field is required.');
      if (f.type === 'email' && value) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return fail('Please enter a valid email address');
        replyTo = value;
      }
      fields.push({ label: f.label, value, type: f.type });
    }
    if (fields.every(f => !f.value)) return fail('The form you are trying to submit is empty.');

    const verdict = await checkSpamImpl(fields);
    const record = { at: new Date().toISOString(), ip, fields: Object.fromEntries(fields.map(f => [f.label, f.value])), ...(verdict ? { spam: verdict } : {}) }; // verdict.brief holds the session brief check
    let saved = false;
    try {
      await mkdir(dataDir, { recursive: true });
      await appendFile(join(dataDir, 'submissions.jsonl'), JSON.stringify(record) + '\n');
      saved = true;
    } catch (e) { console.error('could not save submission', e.message); }

    // Spam is kept in submissions.jsonl but not emailed (if it couldn't be
    // saved, it is emailed so nothing is lost). The sender sees the same
    // thank-you either way, so spammers learn nothing.
    if (verdict?.spam && saved) {
      console.log('spam not emailed', JSON.stringify(record));
      return json(res, 200, { success: true, data: fields });
    }

    let emailed = false;
    try { emailed = await sendEmail(fields, replyTo, verdict?.brief); } catch (e) { console.error(e.message); }
    if (!emailed) console.log('contact submission', JSON.stringify(record));
    if (!saved && !emailed) return fail('Connection issue while submitting the form. Check that you are connected to the Internet and try again.', 500);

    json(res, 200, { success: true, data: fields });
  }

  const server = createServer(async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url || '/', 'http://localhost');
      } catch {
        res.writeHead(400, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Bad Request');
      }
      if (url.pathname === '/wp-admin/admin-ajax.php') {
        if (req.method === 'POST' && url.searchParams.get('action') === 'grunion-contact-form') return await handleContact(req, res);
        return json(res, 400, { success: false });
      }
      if (url.pathname === '/healthz') return json(res, 200, { ok: true });
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...SECURITY_HEADERS, Allow: 'GET, HEAD' }); return res.end();
      }
      const found = await resolveFile(publicDir, url.pathname);
      if (found) return sendFile(req, res, found, 200, createReadStreamImpl);
      // WordPress serves pages with and without a trailing slash.
      if (!url.pathname.endsWith('/') && !extname(url.pathname)) {
        const dir = await resolveFile(publicDir, url.pathname + '/');
        if (dir) {
          const location = url.pathname.replace(/^\/+/, '/') + '/' + url.search;
          res.writeHead(301, { ...SECURITY_HEADERS, Location: location });
          return res.end();
        }
      }
      const notFound = await resolveFile(publicDir, '/404.html');
      if (!notFound) {
        res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
      return sendFile(req, res, notFound, 404, createReadStreamImpl);
    } catch (e) {
      console.error(e);
      try {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
        }
        if (!res.writableEnded && !res.destroyed) res.end('Internal Server Error');
      } catch {
        res.destroy();
      }
    }
  });

  if (sweepIntervalMs > 0) {
    const timer = setInterval(() => rateLimiter.sweep(), sweepIntervalMs);
    timer.unref();
    server.on('close', () => clearInterval(timer));
  }

  return server;
}

const isMain = process.argv[1] && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createAppServer();
  server.listen(PORT, () => console.log(`resohead listening on :${PORT}`));
}
