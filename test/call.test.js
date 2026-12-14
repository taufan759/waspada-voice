// Drives CallSession with a fake WebSocket and a scripted model, the way Conversation Relay would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CallSession } from '../src/call.js';

class FakeWs extends EventEmitter {
  readyState = 1;
  sent = [];
  send(s) { this.sent.push(JSON.parse(s)); }
  push(obj) { this.emit('message', JSON.stringify(obj)); }
}

const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));
const spoken = ws => ws.sent.filter(m => m.type === 'text').map(m => m.token).join('');

test('streams tokens, runs a tool with a filler line, then answers', async () => {
  const ws = new FakeWs();
  const requests = [];
  const chat = async function* ({ messages }) {
    requests.push(messages);
    if (requests.length === 1) {
      yield { type: 'done', toolCalls: [{ id: 'c1', name: 'check_conditions', args: '{"place":"Asia Afrika, Bandung"}' }] };
    } else {
      yield { type: 'text', text: 'The Alun-alun camera ' };
      yield { type: 'text', text: 'shows heavy traffic.' };
      yield { type: 'done', toolCalls: [] };
    }
  };
  const tool = async (ctx, name) => ({ name, cctv: { observation: 'heavy traffic' } });
  const call = new CallSession(ws, { chat, tool, log: () => {} });
  ws.push({ type: 'setup', callSid: 'CA1', from: '+15550001111' });
  ws.push({ type: 'prompt', voicePrompt: 'Traffic on Asia Afrika Bandung', lang: 'en-US', last: true });
  await tick(30);

  assert.match(spoken(ws), /^One moment, I am checking/);
  assert.match(spoken(ws), /shows heavy traffic\.$/);
  assert.equal(ws.sent.at(-1).last, true);
  const second = requests[1];
  assert.equal(second.at(-2).tool_calls[0].function.name, 'check_conditions');
  assert.equal(second.at(-1).role, 'tool');
  assert.equal(requests[0].at(-1).role, 'user', 'no empty assistant message is sent to the model');
  call.close();
});

test('interruption stops the reply and keeps only what the caller heard', async () => {
  const ws = new FakeWs();
  let requests = 0;
  const chat = async function* ({ signal }) {
    requests++;
    if (requests === 1) {
      yield { type: 'text', text: 'Banjir di Dago sudah setinggi lutut menurut kamera, ' };
      await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
    }
    yield { type: 'text', text: 'Baik, di Pasteur.' };
    yield { type: 'done', toolCalls: [] };
  };
  const call = new CallSession(ws, { lang: 'id-ID', chat, tool: async () => ({}), log: () => {} });
  ws.push({ type: 'prompt', voicePrompt: 'Banjir di Dago', last: true });
  await tick();
  ws.push({ type: 'interrupt', utteranceUntilInterrupt: 'Banjir di Dago sudah', durationUntilInterruptMs: 900 });
  ws.push({ type: 'prompt', voicePrompt: 'Bukan, di Pasteur', last: true });
  await tick(20);

  const history = call.messages.map(m => `${m.role}:${m.content}`);
  assert.deepEqual(history.slice(1), [
    'user:Banjir di Dago',
    'assistant:Banjir di Dago sudah...',
    'user:Bukan, di Pasteur',
    'assistant:Baik, di Pasteur.',
  ]);
  call.close();
});

test('interrupt during a slow tool drops the half turn and reuses the result', async () => {
  const ws = new FakeWs();
  let toolRuns = 0;
  let requests = 0;
  const chat = async function* () {
    requests++;
    if (requests <= 2) yield { type: 'done', toolCalls: [{ id: `c${requests}`, name: 'check_conditions', args: '{"place":"Dago"}' }] };
    else { yield { type: 'text', text: 'Kamera Dago: lancar.' }; yield { type: 'done', toolCalls: [] }; }
  };
  const tool = async () => { toolRuns++; await tick(30); return { ok: true }; };
  const call = new CallSession(ws, { lang: 'id-ID', chat, tool, log: () => {} });
  ws.push({ type: 'prompt', voicePrompt: 'Cek Dago', last: true });
  await tick(5);
  ws.push({ type: 'interrupt', utteranceUntilInterrupt: 'Sebentar', durationUntilInterruptMs: 300 });
  ws.push({ type: 'prompt', voicePrompt: 'Halo?', last: true });
  await tick(80);

  assert.equal(toolRuns, 1, 'same lookup runs once');
  const roles = call.messages.map(m => m.role);
  assert.deepEqual(roles, ['assistant', 'user', 'user', 'assistant', 'tool', 'assistant']);
  call.close();
});

test('language switch sends a language message and tags tokens', async () => {
  const ws = new FakeWs();
  const call = new CallSession(ws, { lang: 'en-US', chat: async function* () { yield { type: 'done', toolCalls: [] }; }, log: () => {} });
  call.setLanguage('id-ID');
  call.speak('Halo');
  assert.deepEqual(ws.sent[0], { type: 'language', ttsLanguage: 'id-ID', transcriptionLanguage: 'id-ID' });
  assert.equal(ws.sent[1].lang, 'id-ID');
  call.close();
});
