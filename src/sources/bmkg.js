// BMKG "Peringatan Dini Cuaca" (nowcast): an RSS list of CAP 1.2 alerts, each with polygons.
import { get, cached, distanceKm } from '../http.js';

const FEED = 'https://www.bmkg.go.id/alerts/nowcast/id';
const NEAR_KM = 10;

export function parseCap(xml) {
  const tag = name => xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? '';
  const polygons = [...xml.matchAll(/<polygon>([\s\S]*?)<\/polygon>/g)].map(m =>
    m[1].trim().split(/\s+/).map(pair => {
      const [lat, lon] = pair.split(',').map(Number);
      return { lat, lon };
    }),
  );
  return {
    headline: tag('headline'),
    event: tag('event'),
    severity: tag('severity'),
    effective: tag('effective'),
    expires: tag('expires'),
    area: tag('areaDesc'),
    description: tag('description'),
    polygons,
  };
}

export function insidePolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a.lat > p.lat) !== (b.lat > p.lat) && p.lon < ((b.lon - a.lon) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lon) inside = !inside;
  }
  return inside;
}

export function alertCovers(alert, point) {
  return alert.polygons.some(poly => insidePolygon(point, poly) || poly.some(v => distanceKm(point, v) < NEAR_KM));
}

const alerts = cached(10 * 60_000, async () => {
  const rss = await get(FEED);
  const links = [...rss.matchAll(/<link>(https:\/\/www\.bmkg\.go\.id\/alerts\/nowcast\/id\/[^<]+_alert\.xml)<\/link>/g)].map(m => m[1]);
  const out = [];
  for (let i = 0; i < links.length; i += 6) {
    const batch = await Promise.allSettled(links.slice(i, i + 6).map(l => get(l)));
    for (const r of batch) if (r.status === 'fulfilled') out.push(parseCap(r.value));
  }
  return out;
});

export async function warningsNear(point, now = Date.now()) {
  const list = await alerts();
  const seen = new Set();
  return list
    .filter(a => Date.parse(a.expires) > now && alertCovers(a, point))
    .filter(a => !seen.has(a.headline + a.expires) && seen.add(a.headline + a.expires))
    .map(a => ({
      headline: a.headline,
      event: a.event,
      severity: a.severity,
      until: a.expires,
      impact: a.description.match(/dampak berupa ([^.]+)/)?.[1] ?? '',
    }));
}

export const warmBmkg = () => alerts().catch(() => {});
