// Place lookup (OpenStreetMap Nominatim) and current rain (Open-Meteo). Both free, no key.
import { get } from '../http.js';

let lastNominatim = 0;

export async function geocode(query) {
  // Nominatim policy: at most one request per second.
  const wait = lastNominatim + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastNominatim = Date.now();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=id&q=${encodeURIComponent(query)}`;
  const [hit] = await get(url, { as: 'json', timeoutMs: 5000, headers: { 'Accept-Language': 'id,en' } });
  if (!hit) return null;
  return { lat: +hit.lat, lon: +hit.lon, name: hit.display_name.split(',').slice(0, 3).join(',').trim() };
}

const WMO = { 0: 'clear', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 51: 'drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'moderate rain', 65: 'heavy rain', 80: 'rain showers', 81: 'heavy rain showers', 82: 'violent rain showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail' };

export async function rainNow({ lat, lon }) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=precipitation,weather_code&hourly=precipitation&forecast_hours=3&timezone=Asia%2FJakarta`;
  const d = await get(url, { as: 'json', timeoutMs: 5000 });
  return {
    now: WMO[d.current.weather_code] ?? `code ${d.current.weather_code}`,
    mm_last_15min: d.current.precipitation,
    mm_next_3h: +d.hourly.precipitation.reduce((a, b) => a + b, 0).toFixed(1),
  };
}
