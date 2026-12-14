import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import twilio from 'twilio';
import { CallSession } from './call.js';
import { streamChat } from './llm.js';
import { GREETING } from './prompt.js';
import { publicReports, pendingReports, markDelivered, readFrame } from './reports.js';
import { warmBmkg } from './sources/bmkg.js';
import { warmCameras } from './sources/cctv.js';

const env = process.env;
const PORT = +env.PORT || 8080;
const PUBLIC_URL = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || (env.SPACE_HOST && `https://${env.SPACE_HOST}`) || `http://localhost:${PORT}`).replace(/\/$/, '');
const MAX_CALLS = +env.MAX_CALLS || 4;
const PROD = env.NODE_ENV === 'production';
if (PROD && !env.TWILIO_AUTH_TOKEN) throw new Error('TWILIO_AUTH_TOKEN is required in production (webhook signature check)');

const VOICES = {
  'en-US': { voice: env.VOICE_EN || 'en-US-Chirp3-HD-Charon' },
  'id-ID': { voice: env.VOICE_ID || 'id-ID-Chirp3-HD-Charon' },
};

const tickets = new Map(); // one-time WebSocket tickets issued by /voice
const active = new Set();
const hits = new Map(); // rate limit buckets

function limited(key, max, windowMs) {
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter(t => now - t < windowMs);
  list.push(now);
  hits.set(key, list);
  return list.length > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, list] of hits) if (list.every(t => now - t > 3_600_000)) hits.delete(k);
  for (const [k, t] of tickets) if (now - t.at > 60_000) tickets.delete(k);
}, 60_000).unref();

const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  ...(PROD && { 'Strict-Transport-Security': 'max-age=31536000' }),
};

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { ...HEADERS, 'Content-Type': type });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function readForm(req) {
  let raw = '';
  for await (const c of req) {
    raw += c;
    if (raw.length > 20_000) throw new Error('body too large');
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

function fromTwilio(req, params) {
  if (!env.TWILIO_AUTH_TOKEN) return true; // local development
  return twilio.validateRequest(env.TWILIO_AUTH_TOKEN, req.headers['x-twilio-signature'] ?? '', PUBLIC_URL + req.url, params);
}

const clientIp = req => String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress).split(',')[0].trim();

export function voiceTwiml({ lang, ticket }) {
  const r = new twilio.twiml.VoiceResponse();
  const relay = r.connect({ action: `${PUBLIC_URL}/voice/done` }).conversationRelay({
    url: `${PUBLIC_URL.replace(/^http/, 'ws')}/relay?t=${ticket}`,
    welcomeGreeting: GREETING[lang],
    welcomeGreetingInterruptible: 'any',
    interruptible: 'any',
    language: lang,
    ttsProvider: 'Google',
    voice: VOICES[lang].voice,
    transcriptionProvider: 'Deepgram',
    speechModel: 'nova-3-general',
    dtmfDetection: true,
    hints: 'banjir,macet,jalan rusak,longsor,pohon tumbang,genangan,Bandung,Semarang,Yogyakarta,Malioboro,Dago,Asia Afrika,Simpang Lima,Pasteur',
  });
  for (const code of Object.keys(VOICES)) {
    relay.language({ code, ttsProvider: 'Google', voice: VOICES[code].voice, transcriptionProvider: 'Deepgram', speechModel: 'nova-3-general' });
  }
  return r.toString();
}

function busyTwiml(lang) {
  const r = new twilio.twiml.VoiceResponse();
  r.say({ language: lang }, lang === 'id-ID' ? 'Maaf, semua jalur sedang sibuk. Silakan telepon lagi sebentar lagi.' : 'Sorry, all lines are busy. Please call again in a minute.');
  return r.toString();
}

const indexHtml = () => fs.readFileSync(new URL('../public/index.html', import.meta.url));

async function route(req, res) {
  const url = new URL(req.url, PUBLIC_URL);
  const p = url.pathname;

  if (req.method === 'GET' && p === '/') return send(res, 200, indexHtml(), 'text/html; charset=utf-8');
  if (req.method === 'GET' && p === '/up') return send(res, 200, { ok: true, activeCalls: active.size, uptime: Math.round(process.uptime()) });

  if (req.method === 'POST' && p === '/voice') {
    const params = await readForm(req);
    if (!fromTwilio(req, params)) return send(res, 403, { error: 'bad signature' });
    const from = params.From ?? '';
    const lang = params.lang === 'id-ID' || params.lang === 'en-US' ? params.lang : from.startsWith('+62') ? 'id-ID' : 'en-US';
    if (active.size >= MAX_CALLS || limited(`call:${from}`, 12, 3_600_000)) return send(res, 200, busyTwiml(lang), 'text/xml');
    const ticket = crypto.randomBytes(16).toString('hex');
    tickets.set(ticket, { lang, at: Date.now() });
    return send(res, 200, voiceTwiml({ lang, ticket }), 'text/xml');
  }

  if (req.method === 'POST' && p === '/voice/done') {
    const params = await readForm(req);
    if (!fromTwilio(req, params)) return send(res, 403, { error: 'bad signature' });
    if (params.ErrorCode) console.log('relay ended with error', params.ErrorCode, params.ErrorMessage);
    const r = new twilio.twiml.VoiceResponse();
    r.hangup();
    return send(res, 200, r.toString(), 'text/xml');
  }

  if (req.method === 'GET' && p === '/token') {
    if (!env.TWILIO_API_KEY || !env.TWIML_APP_SID) return send(res, 404, { error: 'browser calling not configured' });
    if (limited(`token:${clientIp(req)}`, 6, 600_000)) return send(res, 429, { error: 'too many requests' });
    const { AccessToken } = twilio.jwt;
    const token = new AccessToken(env.TWILIO_ACCOUNT_SID, env.TWILIO_API_KEY, env.TWILIO_API_SECRET, {
      identity: `web-${crypto.randomBytes(4).toString('hex')}`,
      ttl: 600,
    });
    token.addGrant(new AccessToken.VoiceGrant({ outgoingApplicationSid: env.TWIML_APP_SID }));
    return send(res, 200, { token: token.toJwt() });
  }

  if (req.method === 'GET' && p === '/api/reports') return send(res, 200, { phone: env.PHONE_NUMBER ?? null, reports: publicReports() });

  const frame = p.match(/^\/frames\/([a-f0-9]{12})\.jpg$/);
  if (req.method === 'GET' && frame) {
    const jpeg = readFrame(frame[1]);
    return jpeg ? send(res, 200, jpeg, 'image/jpeg') : send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/bridge/')) {
    const auth = req.headers.authorization ?? '';
    const want = `Bearer ${env.BRIDGE_TOKEN}`;
    if (!env.BRIDGE_TOKEN || auth.length !== want.length || !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(want))) {
      return send(res, 401, { error: 'unauthorized' });
    }
    if (req.method === 'GET' && p === '/api/bridge/pending') return send(res, 200, { reports: pendingReports() });
    const ack = p.match(/^\/api\/bridge\/ack\/([A-Z0-9-]+)$/);
    if (req.method === 'POST' && ack) return send(res, markDelivered(ack[1]) ? 200 : 404, { id: ack[1] });
  }

  send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  route(req, res).catch(err => {
    console.error('http error', err.message);
    if (!res.headersSent) send(res, 500, { error: 'server error' });
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, PUBLIC_URL);
  const ticket = tickets.get(url.searchParams.get('t'));
  if (url.pathname !== '/relay' || !ticket) return socket.destroy();
  tickets.delete(url.searchParams.get('t'));
  wss.handleUpgrade(req, socket, head, ws => {
    const call = new CallSession(ws, { lang: ticket.lang, maxSeconds: +env.MAX_CALL_SECONDS || 420 });
    active.add(call);
    ws.on('close', () => active.delete(call));
  });
});

server.listen(PORT, () => {
  console.log(`Waspada listening on ${PORT} (${PUBLIC_URL})`);
  warmBmkg();
  warmCameras();
  checkModel();
});

// Logs once at boot whether the configured model answers, and how fast, so a bad key or model id shows in the logs.
async function checkModel() {
  const started = Date.now();
  try {
    let first = 0;
    for await (const ev of streamChat({ messages: [{ role: 'user', content: 'Say OK.' }] })) {
      if (ev.type === 'text' && !first) first = Date.now() - started;
    }
    console.log(`LLM ${env.LLM_MODEL} ok, first token ${first} ms`);
  } catch (err) {
    console.error(`LLM ${env.LLM_MODEL} check failed: ${err.message}`);
  }
}
