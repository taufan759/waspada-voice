// Small fetch helpers shared by the data sources. Every outside call has a timeout.
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

export async function get(url, { headers = {}, timeoutMs = 8000, as = 'text' } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return as === 'json' ? res.json() : res.text();
}

// Keeps the last good value for ttlMs and refreshes it on the next read after that.
export function cached(ttlMs, load) {
  let value, at = 0, inflight = null;
  return async () => {
    if (value !== undefined && Date.now() - at < ttlMs) return value;
    inflight ??= load()
      .then(v => { value = v; at = Date.now(); return v; })
      .catch(err => { if (value !== undefined) return value; throw err; })
      .finally(() => { inflight = null; });
    return inflight;
  };
}

export function distanceKm(a, b) {
  const rad = d => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
