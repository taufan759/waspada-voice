// Report store. Upstash Redis (REST) when configured, so every serverless instance sees the same reports;
// otherwise an in-memory copy for local runs and tests.
// shortcut: in-memory mode loses reports on restart, fine for development only.
import crypto from 'node:crypto';

const env = process.env;
const REDIS_URL = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
const MAX = 300;
const KEEP_SECONDS = 30 * 86400;

const mem = { kv: new Map(), lists: new Map(), sets: new Map() };
const list = k => mem.lists.get(k) ?? mem.lists.set(k, []).get(k);
const set = k => mem.sets.get(k) ?? mem.sets.set(k, new Set()).get(k);

// The handful of Redis commands this file uses, run in memory.
function local([cmd, key, ...a]) {
  switch (cmd) {
    case 'SET': mem.kv.set(key, a[0]); return 'OK';
    case 'GET': return mem.kv.get(key) ?? null;
    case 'MGET': return [key, ...a].map(k => mem.kv.get(k) ?? null);
    case 'INCR': { const n = +(mem.kv.get(key) ?? 0) + 1; mem.kv.set(key, String(n)); return n; }
    case 'LPUSH': list(key).unshift(...a.reverse()); return list(key).length;
    case 'LTRIM': mem.lists.set(key, list(key).slice(+a[0], +a[1] + 1)); return 'OK';
    case 'LRANGE': return list(key).slice(+a[0], +a[1] + 1);
    case 'SADD': return a.filter(m => !set(key).has(m) && set(key).add(m)).length;
    case 'SREM': return a.filter(m => set(key).delete(m)).length;
    case 'SMEMBERS': return [...set(key)];
    default: throw new Error(`unsupported command ${cmd}`);
  }
}

async function redis(command) {
  if (!REDIS_URL) return local(command);
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(5000),
  });
  const body = await res.json();
  if (body.error) throw new Error(`redis: ${body.error}`);
  return body.result;
}

const getMany = async ids => ids.length
  ? (await redis(['MGET', ...ids.map(id => `report:${id}`)])).filter(Boolean).map(s => JSON.parse(s))
  : [];

export async function saveFrame(jpeg) {
  const id = crypto.randomBytes(6).toString('hex');
  await redis(['SET', `frame:${id}`, jpeg.toString('base64'), 'EX', KEEP_SECONDS]);
  return id;
}

export async function readFrame(id) {
  if (!/^[a-f0-9]{12}$/.test(id)) return null;
  const b64 = await redis(['GET', `frame:${id}`]);
  return b64 ? Buffer.from(b64, 'base64') : null;
}

export async function addReport(r) {
  const n = await redis(['INCR', 'report:seq']);
  const report = {
    id: `WSP-${String(n + 1000).slice(-4)}${crypto.randomBytes(1).toString('hex').toUpperCase()}`,
    createdAt: new Date().toISOString(),
    ...r,
  };
  await redis(['SET', `report:${report.id}`, JSON.stringify(report), 'EX', KEEP_SECONDS]);
  await redis(['LPUSH', 'reports', report.id]);
  await redis(['LTRIM', 'reports', 0, MAX - 1]);
  await redis(['SADD', 'pending', report.id]);
  return report;
}

// What the public board shows: no caller number, no call id.
export async function publicReports(limit = 30) {
  const ids = await redis(['LRANGE', 'reports', 0, limit - 1]);
  return (await getMany(ids)).map(({ caller, callSid, ...rest }) => rest);
}

export const pendingReports = async () => getMany(await redis(['SMEMBERS', 'pending']));

export const markDelivered = async id => (await redis(['SREM', 'pending', id])) > 0;
