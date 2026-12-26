// Start with:
//   GOOGLE_CLIENT_ID=... SESSION_SECRET=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node server.js
// (Node 18 or newer, nothing to install)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEY = process.env.ANTHROPIC_API_KEY;
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const PORT = process.env.PORT || 3000;
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 12);        // messages per person per minute
const MAX_DAILY = Number(process.env.MAX_DAILY_REQUESTS || 800);     // total messages per day, keeps you inside the free allowance
const SESSION_DAYS = 7;
const CF_ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;                 // for making images
const CF_TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const IMAGE_PER_MIN = Number(process.env.IMAGE_PER_MIN || 3);         // images per person per minute
const MAX_DAILY_IMAGES = Number(process.env.MAX_DAILY_IMAGES || 40);  // images per day for the whole site
// Chat and pictures both run on Cloudflare Workers AI. Nothing here needs Claude.
// (Optional: set CHAT_PROVIDER=claude plus ANTHROPIC_API_KEY to answer chat with Claude instead.)
const CHAT_PROVIDER = process.env.CHAT_PROVIDER === 'claude' ? 'claude' : 'cloudflare';
const CF_CHAT_MODEL = process.env.CF_CHAT_MODEL || '@cf/meta/llama-3.1-8b-instruct';
const BLOCKED = /\b(nude|naked|nsfw|porn|porno|sex|sexual|erotic|topless|genitals|boobs|breasts|fetish|gore|beheading|decapitat|dismember|rape|lynching|child abuse)\b/i;
const SYSTEM = 'You are PanuAi, a friendly, clear assistant. Keep answers concise and use plain text without markdown. Reply in the same language the person writes in.';

if (!CLIENT_ID) {
  console.error('Set GOOGLE_CLIENT_ID first.');
  process.exit(1);
}
if (CHAT_PROVIDER === 'cloudflare' && (!CF_ACCOUNT || !CF_TOKEN)) {
  console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN first.');
  process.exit(1);
}
if (CHAT_PROVIDER === 'claude' && !KEY) {
  console.error('CHAT_PROVIDER=claude needs ANTHROPIC_API_KEY.');
  process.exit(1);
}
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is not set, so everyone is signed out whenever the server restarts.');

const page = fs.readFileSync(path.join(__dirname, 'index.html'));
const worker = fs.readFileSync(path.join(__dirname, 'sw.js'));

// ---- rate limits ----
const hits = new Map();
let day = '', dayCount = 0;
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of hits) if (!arr.some(t => now - t < 60000)) hits.delete(k);
}, 300000).unref();
function tooFast(id, limit = RATE_PER_MIN) {
  const now = Date.now();
  const arr = (hits.get(id) || []).filter(t => now - t < 60000);
  arr.push(now);
  hits.set(id, arr);
  return arr.length > limit;
}
function overDailyCap() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; dayCount = 0; }
  return ++dayCount > MAX_DAILY;
}
let imgDay = '', imgCount = 0;
function overImageCap() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== imgDay) { imgDay = today; imgCount = 0; }
  return ++imgCount > MAX_DAILY_IMAGES;
}
function visitorIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
}

// ---- sessions: a signed cookie, no database needed ----
function mac(body) { return crypto.createHmac('sha256', SECRET).update(body).digest('base64url'); }
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return body + '.' + mac(body);
}
function readSession(req) {
  const m = /(?:^|; )panuai=([^;]+)/.exec(req.headers.cookie || '');
  if (!m) return null;
  const [body, tag] = m[1].split('.');
  if (!body || !tag) return null;
  const good = mac(body);
  if (tag.length !== good.length || !crypto.timingSafeEqual(Buffer.from(tag), Buffer.from(good))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    return p.exp > Date.now() ? p : null;
  } catch (e) { return null; }
}
function cookie(value, maxAge, req) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  return 'panuai=' + value + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAge + (secure ? '; Secure' : '');
}
const publicUser = u => ({ name: u.name, email: u.email, picture: u.picture });

// ---- check the Google sign-in token ----
async function verifyGoogle(credential) {
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential), {
    signal: AbortSignal.timeout(10000)
  });
  if (!r.ok) return null;
  const t = await r.json();
  const issuerOk = t.iss === 'accounts.google.com' || t.iss === 'https://accounts.google.com';
  if (t.aud !== CLIENT_ID || !issuerOk || String(t.email_verified) !== 'true' || Number(t.exp) * 1000 < Date.now()) return null;
  return { sub: t.sub, email: t.email, name: t.name || t.email, picture: t.picture || '' };
}

// Answers a chat. Cloudflare Workers AI by default.
async function chatReply(clean) {
  if (CHAT_PROVIDER === 'claude') {
    const api = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1000, system: SYSTEM, messages: clean }),
      signal: AbortSignal.timeout(60000)
    });
    const data = await api.json();
    if (!api.ok) throw new Error('claude ' + api.status);
    return data.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
  }
  const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + CF_ACCOUNT + '/ai/run/' + CF_CHAT_MODEL, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + CF_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'system', content: SYSTEM }].concat(clean), max_tokens: 800 }),
    signal: AbortSignal.timeout(60000)
  });
  const d = await r.json().catch(() => null);
  const out = d && d.result;
  const text = out && (out.response || (out.choices && out.choices[0] && out.choices[0].message && out.choices[0].message.content));
  if (!r.ok || !text) throw new Error('cloudflare ' + r.status + ' ' + JSON.stringify(d && (d.errors || d.error)));
  return String(text);
}

function send(res, status, body, type = 'application/json', headers = {}) {
  res.writeHead(status, Object.assign({
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline' 'wasm-unsafe-eval' https://accounts.google.com/gsi/client https://cdn.jsdelivr.net; style-src 'unsafe-inline' https://accounts.google.com/gsi/style; img-src 'self' data: https://*.googleusercontent.com; connect-src 'self' https:; frame-src https://accounts.google.com/gsi/; worker-src 'self' blob:; frame-ancestors 'none'",
    'Cache-Control': type === 'application/json' ? 'no-store' : 'no-cache'
  }, headers));
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req, limit = 100000) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > limit) { reject(new Error('too big')); req.destroy(); } });
    req.on('end', () => resolve(raw));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && (url === '/' || url === '/index.html')) return send(res, 200, page, 'text/html; charset=utf-8');
    if (req.method === 'GET' && url === '/sw.js') return send(res, 200, worker, 'text/javascript; charset=utf-8', { 'Service-Worker-Allowed': '/' });
    if (req.method === 'GET' && url === '/healthz') return send(res, 200, { ok: true });
    if (req.method === 'GET' && url === '/api/config') return send(res, 200, { googleClientId: CLIENT_ID });

    if (req.method === 'GET' && url === '/api/session') {
      const s = readSession(req);
      return s ? send(res, 200, { user: publicUser(s) }) : send(res, 401, { error: 'Not signed in.' });
    }

    if (req.method === 'POST' && url === '/api/login') {
      if (tooFast('login:' + visitorIp(req))) return send(res, 429, { error: 'Too many sign-in attempts. Wait a moment and try again.' });
      const { credential } = JSON.parse(await readBody(req));
      if (typeof credential !== 'string' || credential.length > 4000) return send(res, 400, { error: 'Invalid sign-in.' });
      const u = await verifyGoogle(credential);
      if (!u) return send(res, 401, { error: 'Google sign-in could not be verified. Please try again.' });
      const token = sign(Object.assign({}, u, { exp: Date.now() + SESSION_DAYS * 86400000 }));
      return send(res, 200, { user: publicUser(u) }, 'application/json', { 'Set-Cookie': cookie(token, SESSION_DAYS * 86400, req) });
    }

    if (req.method === 'POST' && url === '/api/logout') {
      return send(res, 200, { ok: true }, 'application/json', { 'Set-Cookie': cookie('', 0, req) });
    }

    if (req.method === 'POST' && url === '/api/image') {
      const session = readSession(req);
      if (!session) return send(res, 401, { error: 'Your session ended. Signing you in again\u2026' });
      if (!CF_ACCOUNT || !CF_TOKEN) return send(res, 501, { error: 'Image making is not set up on this site yet.' });
      if (tooFast('img:' + session.sub, IMAGE_PER_MIN)) return send(res, 429, { error: 'You are making images too fast. Wait a minute and try again.' });
      if (overImageCap()) return send(res, 429, { error: 'PanuAi has made its limit of images for today. Please come back tomorrow.' });
      const body = JSON.parse(await readBody(req));
      const wish = String(body.prompt || '').trim().slice(0, 500);
      if (!wish) return send(res, 400, { error: 'Describe the picture you want.' });
      const prompt = BLOCKED.test(wish) ? null : wish;
      if (!prompt) return send(res, 422, { error: 'Sorry, I cannot make that picture. Try describing something else.' });
      const r = await fetch('https://api.cloudflare.com/client/v4/accounts/' + CF_ACCOUNT + '/ai/run/@cf/black-forest-labs/flux-1-schnell', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + CF_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, num_steps: 4 }),
        signal: AbortSignal.timeout(60000)
      });
      const d = await r.json().catch(() => null);
      const image = d && ((d.result && d.result.image) || d.image);
      if (!r.ok || !image) {
        console.error('Image error:', r.status, d && (d.errors || d.error));
        return send(res, 502, { error: 'The image maker is busy right now. Please try again in a moment.' });
      }
      return send(res, 200, { image });
    }

    if (req.method === 'POST' && url === '/api/chat') {
      const session = readSession(req);
      if (!session) return send(res, 401, { error: 'Your session ended. Signing you in again\u2026' });
      if (tooFast(session.sub)) return send(res, 429, { error: 'You are sending messages too fast. Wait a moment and try again.', fallback: true });
      if (overDailyCap()) return send(res, 429, { error: 'PanuAi has reached its limit for today. Please come back tomorrow.', fallback: true });
      const body = JSON.parse(await readBody(req));
      if (!Array.isArray(body.messages) || !body.messages.length) return send(res, 400, { error: 'No message was sent.' });
      const clean = body.messages.slice(-20).map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: String(m.content).slice(0, 4000)
      }));
      while (clean.length && clean[0].role !== 'user') clean.shift();
      if (!clean.length || clean[clean.length - 1].role !== 'user') return send(res, 400, { error: 'Invalid conversation.' });
      let reply;
      try { reply = await chatReply(clean); }
      catch (e) {
        console.error('Chat error:', e.message);
        return send(res, 502, { error: 'The AI service is busy right now. Please try again in a moment.' });
      }
      return send(res, 200, { reply });
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Something went wrong on the server. Please try again.' });
  }
});

server.listen(PORT, () => console.log('PanuAi running on port ' + PORT));
