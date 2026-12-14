import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCap, insidePolygon, alertCovers } from '../src/sources/bmkg.js';
import { rankCameras } from '../src/sources/cctv.js';

const CAP = `<alert><info><event>Hujan Lebat dan Petir</event><severity>Moderate</severity>
<effective>2026-12-14T13:20:00+07:00</effective><expires>2026-12-14T15:20:00+07:00</expires>
<headline>Hujan Lebat disertai Petir di Jawa Barat</headline>
<description>... berpotensi menimbulkan dampak berupa jarak pandang berkurang, dan banjir lokal. Masyarakat ...</description>
<area><areaDesc>Jawa Barat</areaDesc><polygon>-6.90,107.58 -6.90,107.64 -6.95,107.64 -6.95,107.58 -6.90,107.58</polygon></area></info></alert>`;

test('parses a BMKG CAP alert with its polygon', () => {
  const a = parseCap(CAP);
  assert.equal(a.headline, 'Hujan Lebat disertai Petir di Jawa Barat');
  assert.equal(a.polygons.length, 1);
  assert.deepEqual(a.polygons[0][0], { lat: -6.9, lon: 107.58 });
});

test('point in polygon and nearby coverage', () => {
  const a = parseCap(CAP);
  const alunAlun = { lat: -6.921, lon: 107.606 };
  assert.ok(insidePolygon(alunAlun, a.polygons[0]));
  assert.ok(!insidePolygon({ lat: -7.8, lon: 110.36 }, a.polygons[0]));
  assert.ok(alertCovers(a, { lat: -6.96, lon: 107.6 }), 'just outside but within 10 km counts');
  assert.ok(!alertCovers(a, { lat: -7.8, lon: 110.36 }), 'Yogyakarta is not covered');
});

test('camera ranking prefers name matches, then distance', () => {
  const cams = [
    { city: 'Bandung', name: 'CCTV ALUN-ALUN 01 - BANCEUY', lat: -6.921, lon: 107.606 },
    { city: 'Bandung', name: 'SIMPANG DAGO', lat: -6.885, lon: 107.613 },
    { city: 'Bandung', name: 'PASTEUR', lat: -6.894, lon: 107.58 },
    { city: 'Bandung', name: 'SP LIMA', lat: -6.93, lon: 107.6 },
    { city: 'Semarang', name: 'SIMPANG LIMA', cityCenter: { lat: -6.99, lon: 110.42 } },
  ];
  const semarang = rankCameras(cams, { lat: -6.99, lon: 110.42 }, 'Simpang Lima, Semarang');
  assert.deepEqual(semarang.map(c => c.name), ['SIMPANG LIMA'], 'a same-named camera in another city is ignored');
  const nearAlun = rankCameras(cams, { lat: -6.922, lon: 107.607 }, 'Jalan Asia Afrika, Bandung');
  assert.equal(nearAlun[0].name, 'CCTV ALUN-ALUN 01 - BANCEUY');
  assert.ok(nearAlun.every(c => c.km <= 4));
  const byName = rankCameras(cams, null, 'Simpang Lima Semarang');
  assert.equal(byName[0].name, 'SIMPANG LIMA');
  assert.equal(rankCameras(cams, { lat: -7.8, lon: 110.36 }, 'Malioboro').length, 0);
});
