import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import twilio from 'twilio';
import { CallSession } from './call.js';
import { streamChat } from './llm.js';
import { runTool } from './tools.js';
import { GREETING } from './prompt.js';
import { publicReports, pendingReports, markDelivered, readFrame } from './reports.js';
import { warmBmkg } from './sources/bmkg.js';
import { warmCameras, sources as cameraSources, grabFrame } from './sources/cctv.js';
import ffmpegPath from 'ffmpeg-static';

const env = process.env;
const PORT = +env.PORT || 8080;
const PUBLIC_URL = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || (env.VERCEL_PROJECT_PRODUCTION_URL && `https://${env.VERCEL_PROJECT_PRODUCTION_URL}`) || `http://localhost:${PORT}`).replace(/\/$/, '');
const MAX_CALLS = +env.MAX_CALLS || 4;
const PROD = env.NODE_ENV === 'production';
if (PROD && !env.TWILIO_AUTH_TOKEN) throw new Error('TWILIO_AUTH_TOKEN is required in production (webhook signature check)');

const VOICES = {
  'en-US': { voice: env.VOICE_EN || 'en-US-Chirp3-HD-Charon' },
  'id-ID': { voice: env.VOICE_ID || 'id-ID-Chirp3-HD-Charon' },
};

// shortcut: call count and rate limits live in each instance's memory; on Vercel that is per instance, not global.
const active = new Set();
const hits = new Map();

// The relay URL carries a signed ticket (language + expiry), so any instance can check it without shared state.
const TICKET_KEY = env.TWILIO_AUTH_TOKEN || crypto.randomBytes(32).toString('hex');
const sign = text => crypto.createHmac('sha256', TICKET_KEY).update(text).digest('hex').slice(0, 32);
export const makeTicket = (lang, now = Date.now()) => `${lang}.${now + 60_000}.${sign(`${lang}.${now + 60_000}`)}`;
export function checkTicket(ticket, now = Date.now()) {
  const [lang, exp, mac] = String(ticket).split('.');
  const want = sign(`${lang}.${exp}`);
  const ok = VOICES[lang] && +exp > now && mac?.length === want.length && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want));
  return ok ? lang : null;
}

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
    return send(res, 200, voiceTwiml({ lang, ticket: makeTicket(lang) }), 'text/xml');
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

  if (req.method === 'GET' && p === '/api/reports') return send(res, 200, { phone: env.PHONE_NUMBER ?? null, reports: await publicReports() });

  const frame = p.match(/^\/frames\/([a-f0-9]{12})\.jpg$/);
  if (req.method === 'GET' && frame) {
    const jpeg = await readFrame(frame[1]);
    return jpeg ? send(res, 200, jpeg, 'image/jpeg') : send(res, 404, { error: 'not found' });
  }

  if (p.startsWith('/api/bridge/')) {
    const auth = req.headers.authorization ?? '';
    const want = `Bearer ${env.BRIDGE_TOKEN}`;
    if (!env.BRIDGE_TOKEN || auth.length !== want.length || !crypto.timingSafeEqual(Buffer.from(auth), Buffer.from(want))) {
      return send(res, 401, { error: 'unauthorized' });
    }
    // Live check from the deployed server: model answer time plus a real conditions lookup.
    if (req.method === 'GET' && p === '/api/bridge/selftest') {
      const started = Date.now();
      const check = await runTool({}, 'check_conditions', { place: url.searchParams.get('place') || 'Jalan Asia Afrika, Bandung' });
      return send(res, 200, { llm: await checkModel(), check, checkMs: Date.now() - started, diag: await diagnose() });
    }
    if (req.method === 'GET' && p === '/api/bridge/pending') return send(res, 200, { reports: await pendingReports() });
    const ack = p.match(/^\/api\/bridge\/ack\/([A-Z0-9-]+)$/);
    if (req.method === 'POST' && ack) return send(res, (await markDelivered(ack[1])) ? 200 : 404, { id: ack[1] });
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
  const lang = checkTicket(url.searchParams.get('t'));
  if (url.pathname !== '/relay' || !lang) return socket.destroy();
  wss.handleUpgrade(req, socket, head, ws => {
    // Vercel closes a function at 300 s, so calls there end a little before that.
    const call = new CallSession(ws, { lang, maxSeconds: +env.MAX_CALL_SECONDS || (env.VERCEL ? 280 : 420) });
    active.add(call);
    ws.on('close', () => active.delete(call));
  });
});

export default server; // Vercel serves this; elsewhere it listens itself

if (!env.VERCEL) server.listen(PORT, () => {
  console.log(`Waspada listening on ${PORT} (${PUBLIC_URL})`);
  warmBmkg();
  warmCameras();
  checkModel().then(r => console.log('LLM check', r));
});

// Whether the configured model answers, and how fast, so a bad key or model id shows up early.
async function checkModel() {
  const started = Date.now();
  try {
    let text = '', first = 0;
    for await (const ev of streamChat({ messages: [{ role: 'user', content: 'Say OK.' }] })) {
      if (ev.type === 'text') { text += ev.text; first ||= Date.now() - started; }
    }
    return { model: env.LLM_MODEL, ok: true, firstTokenMs: first, totalMs: Date.now() - started, text: text.slice(0, 40) };
  } catch (err) {
    return { model: env.LLM_MODEL, ok: false, error: err.message.slice(0, 300) };
  }
}

// Step-by-step timings for the self-test: model list, each camera portal, ffmpeg, one frame grab.
async function diagnose() {
  const timed = async (fn) => { const t = Date.now(); try { return { ok: true, ms: Date.now() - t, ...(await fn()), ms: Date.now() - t }; } catch (e) { return { ok: false, ms: Date.now() - t, error: e.message.slice(0, 200) }; } };
  const base = (env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '');
  const models = await timed(async () => {
    const r = await fetch(`${base}/models`, { headers: { Authorization: `Bearer ${env.LLM_API_KEY}` }, signal: AbortSignal.timeout(8000) });
    const ids = ((await r.json()).data ?? []).map(m => m.id.replace(/^models\//, ''));
    return { status: r.status, hasModel: ids.includes(env.LLM_MODEL), flash: ids.filter(id => id.includes('flash') && !id.includes('image') && !id.includes('tts')) };
  });
  const cams = {};
  let first;
  for (const [name, load] of Object.entries(cameraSources)) {
    cams[name] = await timed(async () => { const list = await load(); first ??= list[0]; return { count: list.length }; });
  }
  const ffmpeg = { path: ffmpegPath, exists: !!ffmpegPath && fs.existsSync(ffmpegPath) };
  const grab = first ? await timed(async () => ({ camera: first.name, bytes: (await grabFrame(first.url))?.length ?? 0 })) : null;
  const candidates = [env.LLM_MODEL, 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];
  const chat = Object.fromEntries(await Promise.all(candidates.map(async model => [model, await timed(async () => {
    const r = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LLM_API_KEY}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK.' }], ...(env.LLM_REASONING_EFFORT && { reasoning_effort: env.LLM_REASONING_EFFORT }) }),
    });
    const j = await r.json();
    return { status: r.status, text: j.choices?.[0]?.message?.content?.slice(0, 30), error: j.error?.message?.slice(0, 160) ?? j[0]?.error?.message?.slice(0, 160) };
  })])));
  return { models, cams, ffmpeg, grab, chat };
}
