// Public city traffic cameras (open government portals) and a one-frame grab with ffmpeg.
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import { get, cached, distanceKm } from '../http.js';

export const sources = {
  bandung: cached(30 * 60_000, async () => {
    const data = await get('https://pelindung.bandung.go.id:8443/api/cek', {
      as: 'json', headers: { Referer: 'https://pelindung.bandung.go.id/' },
    });
    return data.filter(c => c.stream_cctv && c.lat && c.lng).map(c => ({
      city: 'Bandung', name: c.cctv_name.trim(), url: c.stream_cctv, lat: +c.lat, lon: +c.lng,
    }));
  }),
  jogja: cached(30 * 60_000, async () => {
    const data = await get('https://cctv.jogjakota.go.id/home/getdata', {
      as: 'json', headers: { Referer: 'https://cctv.jogjakota.go.id/', 'X-Requested-With': 'XMLHttpRequest' },
    });
    return data.filter(c => c.cctv_link && c.cctv_latitude).map(c => ({
      city: 'Yogyakarta', name: c.cctv_title.trim(), url: c.cctv_link, lat: +c.cctv_latitude, lon: +c.cctv_longitude,
    }));
  }),
  // Semarang's portal lists names but no coordinates, so it is only matched by name.
  semarang: cached(30 * 60_000, async () => {
    const page = await get('https://pantausemar.semarangkota.go.id/');
    return [...page.matchAll(/"name":"([^"]+)","owner_name":"[^"]*","url":"([^"]+\.m3u8)","status":1/g)].map(m => ({
      city: 'Semarang', name: m[1].trim(), url: m[2].replaceAll('\\/', '/'), cityCenter: { lat: -6.99, lon: 110.42 },
    }));
  }),
};

export async function allCameras() {
  const lists = await Promise.allSettled(Object.values(sources).map(load => load()));
  return lists.flatMap(r => (r.status === 'fulfilled' ? r.value : []));
}

const words = s => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2);
const STOP = new Set(['jalan', 'jln', 'cctv', 'kota', 'simpang', 'depan', 'dekat', 'arah', 'the', 'near', 'road', 'street']);

// Cameras ranked by distance; a camera named after the place wins, but only in the same city.
export function rankCameras(cameras, point, query = '', maxKm = 4, cityKm = 25) {
  const q = new Set(words(query).filter(w => !STOP.has(w)));
  return cameras
    .map(c => {
      const nameHits = words(c.name).filter(w => q.has(w)).length * 2 + (q.has(c.city.toLowerCase()) ? 1 : 0);
      const km = point && c.lat != null ? distanceKm(point, c) : null;
      const cityDistance = point && c.cityCenter ? distanceKm(point, c.cityCenter) : km;
      return { ...c, km, nameHits, cityDistance };
    })
    .filter(c => (c.cityDistance == null || c.cityDistance <= cityKm) && (c.nameHits > 1 || (c.km != null && c.km <= maxKm)))
    .sort((a, b) => b.nameHits - a.nameHits || (a.km ?? 99) - (b.km ?? 99));
}

export function grabFrame(url, timeoutMs = 11_000) {
  return new Promise(resolve => {
    const ff = spawn(ffmpegPath || 'ffmpeg', [
      '-loglevel', 'error', '-user_agent', 'Mozilla/5.0', '-rw_timeout', '8000000', '-i', url,
      '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', '-f', 'image2', 'pipe:1',
    ]);
    const chunks = [];
    const timer = setTimeout(() => ff.kill('SIGKILL'), timeoutMs);
    ff.stdout.on('data', c => chunks.push(c));
    ff.on('error', () => resolve(null));
    ff.on('close', code => {
      clearTimeout(timer);
      const buf = Buffer.concat(chunks);
      resolve(code === 0 && buf.length > 1000 ? buf : null);
    });
  });
}

export const warmCameras = () => allCameras().catch(() => {});
