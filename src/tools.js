// Tools the voice agent can call. Each gets the call context (ctx) and returns JSON for the model.
import { geocode, rainNow } from './sources/geo.js';
import { allCameras, rankCameras, grabFrame } from './sources/cctv.js';
import { warningsNear } from './sources/bmkg.js';
import { describeImage } from './llm.js';
import { addReport, saveFrame } from './reports.js';

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

export const toolSchemas = [
  fn('check_conditions',
    'Look up a place in Indonesia and check live conditions there: nearest public traffic CCTV (a fresh frame is described for you), BMKG severe-weather warnings covering it, and current rain. Call as soon as you know roughly where the caller is.',
    {
      place: { type: 'string', description: 'Street or landmark plus city, cleaned up for a map search, e.g. "Jalan Asia Afrika, Bandung" or "Malioboro, Yogyakarta".' },
    }, ['place']),
  fn('submit_report',
    'File the structured incident report. It is forwarded to the responders WhatsApp group with the CCTV frame. Call once you have the type, place and what the caller sees.',
    {
      category: { type: 'string', enum: ['flood', 'traffic_jam', 'road_damage', 'fallen_tree', 'other'] },
      severity: { type: 'string', enum: ['low', 'medium', 'high'], description: 'high = people at risk, water above knee, road impassable.' },
      place: { type: 'string', description: 'Place as the caller described it.' },
      summary_en: { type: 'string', description: 'One or two sentences in English: what the caller reports.' },
      summary_id: { type: 'string', description: 'The same summary in Indonesian.' },
      water_depth_cm: { type: 'number', description: 'Estimated water depth if it is a flood.' },
      people_at_risk: { type: 'boolean' },
    }, ['category', 'severity', 'place', 'summary_en', 'summary_id']),
  fn('set_language', 'Switch speech recognition and the voice to the caller\'s language.',
    { language: { type: 'string', enum: ['en-US', 'id-ID'] } }, ['language']),
  fn('end_call', 'Hang up after your goodbye has been said. Only when the caller has nothing more to add.'),
];

const VISION_PROMPT = 'This is a live frame from a public traffic CCTV camera in Indonesia. In one short English sentence each: traffic density (empty/light/moderate/heavy/standstill), any standing water or flooding on the road, rain or wet surface, any visible incident. If the image is dark, blank or frozen, say so. No speculation beyond the image.';

async function cameraLook(point, place) {
  const ranked = rankCameras(await allCameras(), point, place).slice(0, 3);
  // Grab the three best cameras at once and use whichever answers first; some city streams take 8-10 s.
  const hit = await Promise.any(ranked.map(cam => grabFrame(cam.url).then(jpeg => jpeg ? { cam, jpeg } : Promise.reject()))).catch(() => null);
  if (hit) {
    const { cam, jpeg } = hit;
    const seen = await describeImage(jpeg, VISION_PROMPT).catch(() => '');
    return {
      camera: `${cam.name} (${cam.city})`,
      distance_km: cam.km != null ? +cam.km.toFixed(1) : null,
      frameId: await saveFrame(jpeg),
      takenAt: new Date().toISOString(),
      observation: seen || 'frame captured, description unavailable',
    };
  }
  return ranked.length ? { note: 'nearby cameras are offline right now' } : { note: 'no public CCTV camera covers this area (coverage: Bandung, Yogyakarta, Semarang)' };
}

const settle = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r({ note: 'timed out' }), ms))]).catch(e => ({ note: `unavailable (${e.message.slice(0, 60)})` }));

async function checkConditions(ctx, { place }) {
  const point = await geocode(place).catch(() => null);
  if (!point) {
    // A camera named after the place can still match even when the map search fails.
    const cctv = await settle(cameraLook(null, place), 14_000);
    if (cctv.camera) ctx.lastCheck = { place, cctv };
    return cctv.camera ? { place, cctv } : { error: 'place not found; ask for a nearby landmark or the city' };
  }
  const [cctv, bmkg, rain] = await Promise.all([
    settle(cameraLook(point, place), 15_000),
    settle(warningsNear(point), 6000),
    settle(rainNow(point), 6000),
  ]);
  ctx.lastCheck = { place, point, cctv, bmkg: Array.isArray(bmkg) ? bmkg : [], rain };
  const { frameId, takenAt, ...cctvForModel } = cctv;
  return { located: point.name, cctv: cctvForModel, bmkg_warnings: bmkg, rain };
}

async function submitReport(ctx, args) {
  const check = ctx.lastCheck ?? {};
  const report = await addReport({
    category: args.category,
    severity: args.severity,
    place: args.place,
    located: check.point ? { name: check.point.name, lat: check.point.lat, lon: check.point.lon } : null,
    summary_en: args.summary_en,
    summary_id: args.summary_id,
    water_depth_cm: args.water_depth_cm ?? null,
    people_at_risk: !!args.people_at_risk,
    cctv: check.cctv?.camera ? { camera: check.cctv.camera, frameId: check.cctv.frameId, takenAt: check.cctv.takenAt, observation: check.cctv.observation } : null,
    bmkg: check.bmkg ?? [],
    rain: check.rain?.now ? check.rain : null,
    language: ctx.lang,
    caller: ctx.caller,
    callSid: ctx.callSid,
  });
  ctx.reportId = report.id;
  return { report_id: report.id, status: 'saved and queued for the responders WhatsApp group' };
}

export async function runTool(ctx, name, args) {
  switch (name) {
    case 'check_conditions': return checkConditions(ctx, args);
    case 'submit_report': return submitReport(ctx, args);
    case 'set_language': ctx.setLanguage(args.language); return { ok: true, language: args.language };
    case 'end_call': ctx.endAfterSpeech = true; return { ok: true };
    default: return { error: `unknown tool ${name}` };
  }
}
