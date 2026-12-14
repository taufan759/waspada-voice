import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VERCEL = '1'; // import the server without listening
const { makeTicket, checkTicket } = await import('../src/server.js');
const { addReport, publicReports, pendingReports, markDelivered, saveFrame, readFrame } = await import('../src/reports.js');

test('relay tickets are signed and expire', () => {
  const t = makeTicket('id-ID', 1000);
  assert.equal(checkTicket(t, 2000), 'id-ID');
  assert.equal(checkTicket(t, 62_000), null);
  assert.equal(checkTicket(t.replace('id-ID', 'en-US'), 2000), null);
  assert.equal(checkTicket('nonsense'), null);
});

test('reports: board hides the caller, bridge queue drains once', async () => {
  const frameId = await saveFrame(Buffer.from('jpeg-bytes'));
  assert.equal((await readFrame(frameId)).toString(), 'jpeg-bytes');
  const a = await addReport({ place: 'Dago', caller: '+62811', callSid: 'CA1' });
  const b = await addReport({ place: 'Malioboro' });
  const board = await publicReports();
  assert.deepEqual(board.map(r => r.place), ['Malioboro', 'Dago']);
  assert.equal(board[1].caller, undefined);
  assert.equal((await pendingReports()).length, 2);
  assert.equal(await markDelivered(a.id), true);
  assert.equal(await markDelivered(a.id), false);
  assert.deepEqual((await pendingReports()).map(r => r.id), [b.id]);
});
