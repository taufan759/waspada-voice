import { test } from 'node:test';
import assert from 'node:assert/strict';
import { message } from '../bridge/whatsapp-bridge.mjs';

test('WhatsApp message carries the report and attaches the frame', () => {
  const text = message({
    id: 'WSP-1001A', category: 'flood', severity: 'high', place: 'Jalan Pasteur, Bandung',
    located: { lat: -6.894, lon: 107.58 }, summary_id: 'Air setinggi lutut, motor mogok.',
    water_depth_cm: 50, people_at_risk: false, createdAt: '2026-12-14T07:00:00Z',
    cctv: { camera: 'PASTEUR (Bandung)', takenAt: '2026-12-14T06:59:00Z', observation: 'Standing water on the road.' },
    bmkg: [{ headline: 'Hujan Lebat disertai Petir di Jawa Barat', until: '2026-12-14T10:00:00Z' }],
    rain: { now: 'heavy rain', mm_next_3h: 12 },
  }, '/opt/data/workspace/waspada/WSP-1001A.jpg');
  assert.match(text, /^🚨 BANJIR #WSP-1001A \(TINGGI\)/);
  assert.match(text, /maps\.google\.com\/\?q=-6\.894,107\.58/);
  assert.match(text, /BMKG: Hujan Lebat/);
  assert.ok(text.endsWith('MEDIA:/opt/data/workspace/waspada/WSP-1001A.jpg'));
});
