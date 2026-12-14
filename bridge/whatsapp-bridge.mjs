// Forwards new hotline reports to a WhatsApp group through a Hermes agent ("Lisa") running in Docker.
// Runs on the machine that hosts Hermes; pulls from the public server, so no inbound port is needed.
//   WASPADA_URL=https://... BRIDGE_TOKEN=... WA_TARGET=whatsapp:<group>@g.us node bridge/whatsapp-bridge.mjs [--once]
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const { WASPADA_URL, BRIDGE_TOKEN, WA_TARGET, HERMES_CONTAINER = 'hermes' } = process.env;

const CATEGORY = { flood: 'BANJIR', traffic_jam: 'MACET', road_damage: 'JALAN RUSAK', fallen_tree: 'POHON TUMBANG', other: 'LAPORAN' };
const SEVERITY = { high: 'TINGGI', medium: 'SEDANG', low: 'RENDAH' };
const wib = iso => new Date(iso).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' }) + ' WIB';

export function message(r, mediaPath) {
  const lines = [
    `🚨 ${CATEGORY[r.category] ?? 'LAPORAN'} #${r.id} (${SEVERITY[r.severity] ?? r.severity})`,
    `📍 ${r.place}${r.located ? ` (https://maps.google.com/?q=${r.located.lat},${r.located.lon})` : ''}`,
    `🗣 ${r.summary_id}`,
  ];
  if (r.water_depth_cm) lines.push(`🌊 Perkiraan tinggi air: ${r.water_depth_cm} cm`);
  if (r.people_at_risk) lines.push('⚠️ Ada orang dalam bahaya: pelapor sudah diarahkan ke 112');
  if (r.cctv) lines.push(`📹 CCTV ${r.cctv.camera} (${wib(r.cctv.takenAt)}): ${r.cctv.observation}`);
  for (const w of r.bmkg ?? []) lines.push(`⛈ BMKG: ${w.headline}, berlaku s.d. ${wib(w.until)}`);
  if (r.rain) lines.push(`🌧 Hujan sekarang: ${r.rain.now}, ±${r.rain.mm_next_3h} mm dalam 3 jam`);
  lines.push(`☎ Hotline Waspada, ${wib(r.createdAt)}`);
  if (mediaPath) lines.push(`MEDIA:${mediaPath}`);
  return lines.join('\n');
}

async function api(p, method = 'GET') {
  const res = await fetch(`${WASPADA_URL}${p}`, { method, headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status}`);
  return res.json();
}

async function copyFrame(r) {
  if (!r.cctv?.frameId) return null;
  const res = await fetch(`${WASPADA_URL}/frames/${r.cctv.frameId}.jpg`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) return null;
  const local = path.join(os.tmpdir(), `waspada-${r.id}.jpg`);
  await fs.writeFile(local, Buffer.from(await res.arrayBuffer()));
  const inside = `/opt/data/workspace/waspada/${r.id}.jpg`;
  await run('docker', ['exec', '-u', 'hermes', HERMES_CONTAINER, 'mkdir', '-p', '/opt/data/workspace/waspada']);
  await run('docker', ['cp', local, `${HERMES_CONTAINER}:${inside}`]);
  await fs.rm(local, { force: true });
  return inside;
}

function hermesSend(text) {
  return new Promise((resolve, reject) => {
    const child = execFile('docker', ['exec', '-i', '-u', 'hermes', HERMES_CONTAINER, 'hermes', 'send', '-q', '-t', WA_TARGET, '-f', '-'],
      { timeout: 60_000 }, err => (err ? reject(err) : resolve()));
    child.stdin.end(text);
  });
}

async function once() {
  const { reports } = await api('/api/bridge/pending');
  for (const r of reports) {
    const media = await copyFrame(r).catch(() => null);
    await hermesSend(message(r, media));
    await api(`/api/bridge/ack/${r.id}`, 'POST');
    console.log(`forwarded ${r.id}`);
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  if (!WASPADA_URL || !BRIDGE_TOKEN || !WA_TARGET) throw new Error('set WASPADA_URL, BRIDGE_TOKEN and WA_TARGET');
  if (!/^whatsapp:\S+$/.test(WA_TARGET)) throw new Error('WA_TARGET must look like whatsapp:<id>');
  if (process.argv.includes('--once')) await once();
  else for (;;) {
    await once().catch(err => console.error('bridge:', err.message));
    await new Promise(r => setTimeout(r, 30_000));
  }
}
