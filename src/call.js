// One live phone call over a Conversation Relay WebSocket.
// Twilio does speech-to-text and text-to-speech; this class turns caller text into streamed reply tokens.
import { streamChat } from './llm.js';
import { toolSchemas, runTool } from './tools.js';
import { systemPrompt, GREETING, FILLER } from './prompt.js';

const SLOW_TOOLS = new Set(['check_conditions']);
const MAX_TOOL_ROUNDS = 4;

const nowWib = () => new Date().toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short' });

export class CallSession {
  constructor(ws, { lang = 'en-US', maxSeconds = 420, chat = streamChat, tool = runTool, log = console.log } = {}) {
    this.ws = ws;
    this.chat = chat;
    this.tool = tool;
    this.log = log;
    this.ctx = {
      lang,
      caller: null,
      callSid: null,
      lastCheck: null,
      reportId: null,
      endAfterSpeech: false,
      setLanguage: l => this.setLanguage(l),
    };
    this.messages = [{ role: 'assistant', content: GREETING[lang] }];
    this.turn = null; // { abort, msg: assistant message being built, resultsPushed }
    this.memo = new Map();
    this.hangupTimer = setTimeout(() => this.timeUp(), maxSeconds * 1000).unref();
    ws.on('message', raw => this.onMessage(raw).catch(err => this.log('call error', err)));
    ws.on('close', () => this.close());
  }

  send(obj) {
    if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  speak(token, last = false) {
    this.send({ type: 'text', token, last, lang: this.ctx.lang });
  }

  setLanguage(lang) {
    if (lang === this.ctx.lang) return;
    this.ctx.lang = lang;
    this.send({ type: 'language', ttsLanguage: lang, transcriptionLanguage: lang });
  }

  async onMessage(raw) {
    const m = JSON.parse(raw);
    switch (m.type) {
      case 'setup':
        this.ctx.callSid = m.callSid;
        this.ctx.caller = m.from;
        this.log(`call ${m.callSid} from ${String(m.from).slice(0, -3)}*** lang ${this.ctx.lang}`);
        break;
      case 'prompt':
        if (!m.last) return;
        this.cancelTurn();
        this.messages.push({ role: 'user', content: m.voicePrompt });
        await this.respond();
        break;
      case 'interrupt':
        this.onInterrupt(m.utteranceUntilInterrupt);
        break;
      case 'dtmf':
        if (m.digit === '1') this.setLanguage('en-US');
        if (m.digit === '2') this.setLanguage('id-ID');
        break;
      case 'error':
        this.log('relay error', m.description);
        break;
    }
  }

  // The caller talked over the agent: stop generating and keep only what they actually heard.
  onInterrupt(heard = '') {
    this.cancelTurn(heard);
  }

  // Stops the reply in progress and leaves the history valid for the next request:
  // a half-built message is trimmed to what was heard, or dropped if nothing usable is left.
  cancelTurn(heard) {
    const t = this.turn;
    if (!t) return;
    t.abort.abort();
    this.turn = null;
    const msg = t.msg;
    if (!msg) return;
    if (heard !== undefined && !msg.tool_calls) msg.content = heard ? `${heard}...` : '';
    if ((msg.tool_calls && !t.resultsPushed) || (!msg.tool_calls && !msg.content)) {
      this.messages.splice(this.messages.indexOf(msg), 1);
    }
  }

  // Same tool + same arguments in one call reuse the first result (and an in-flight one),
  // so a caller interrupting during a slow lookup does not trigger it twice.
  runToolOnce(name, args) {
    if (name === 'set_language' || name === 'end_call') return this.tool(this.ctx, name, args);
    const key = name === 'submit_report' ? name : `${name}:${JSON.stringify(args)}`;
    if (!this.memo.has(key)) this.memo.set(key, this.tool(this.ctx, name, args).catch(err => ({ error: err.message })));
    return this.memo.get(key);
  }

  async respond() {
    const turn = (this.turn = { abort: new AbortController() });
    const system = { role: 'system', content: systemPrompt({ lang: this.ctx.lang, now: nowWib() }) };
    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const history = [system, ...this.messages];
        const msg = { role: 'assistant', content: '' };
        turn.msg = msg;
        turn.resultsPushed = false;
        this.messages.push(msg);
        let calls = [];
        for await (const ev of this.chat({ messages: history, tools: toolSchemas, signal: turn.abort.signal })) {
          if (turn !== this.turn) return;
          if (ev.type === 'text') {
            msg.content += ev.text;
            this.speak(ev.text);
          } else calls = ev.toolCalls;
        }
        if (turn !== this.turn) return;
        if (!calls.length) break;

        msg.tool_calls = calls.map(c => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' },
          ...(c.extra_content && { extra_content: c.extra_content }),
        }));
        if (!msg.content) {
          msg.content = null;
          if (calls.some(c => SLOW_TOOLS.has(c.name))) this.speak(`${FILLER[this.ctx.lang]} `);
        }
        const results = await Promise.all(calls.map(async c => {
          let args = {};
          try { args = JSON.parse(c.args || '{}'); } catch { /* model sent bad JSON */ }
          const started = Date.now();
          const out = await this.runToolOnce(c.name, args);
          this.log(`tool ${c.name} ${Date.now() - started}ms`);
          return { role: 'tool', tool_call_id: c.id, content: JSON.stringify(out) };
        }));
        if (turn !== this.turn) return;
        this.messages.push(...results);
        turn.resultsPushed = true;
      }
      if (!turn.msg.content && !turn.msg.tool_calls) this.messages.splice(this.messages.indexOf(turn.msg), 1);
      this.speak('', true);
      if (this.ctx.endAfterSpeech) this.endSoon(turn.msg?.content ?? '');
    } catch (err) {
      if (turn.abort.signal.aborted) return;
      this.log('turn failed', err.message);
      this.speak(this.ctx.lang === 'id-ID' ? 'Maaf, ada gangguan. Bisa diulang?' : 'Sorry, I had a glitch. Could you say that again?', true);
    } finally {
      if (this.turn === turn) this.turn = null;
    }
  }

  // Give the voice time to finish the goodbye before hanging up (~2.6 words per second).
  endSoon(lastText) {
    const ms = 1500 + (lastText.split(/\s+/).length / 2.6) * 1000;
    setTimeout(() => this.send({ type: 'end', handoffData: JSON.stringify({ reason: 'completed', reportId: this.ctx.reportId }) }), ms);
  }

  timeUp() {
    this.cancelTurn();
    this.speak(this.ctx.lang === 'id-ID' ? 'Waktu panggilan habis. Terima kasih atas laporannya.' : 'We have reached the call time limit. Thank you for your report.', true);
    this.endSoon('thank you for your report');
  }

  close() {
    clearTimeout(this.hangupTimer);
    this.cancelTurn();
    this.log(`call ${this.ctx.callSid} closed, report ${this.ctx.reportId ?? 'none'}`);
  }
}
