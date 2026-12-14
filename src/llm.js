// Streaming client for any OpenAI-compatible chat endpoint (Gemini, Groq, OpenAI...).
// Yields {type:'text', text} as tokens arrive, then {type:'done', toolCalls}.
const BASE = (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, '');

function body(model, messages, extra) {
  const b = { model, messages, ...extra };
  if (process.env.LLM_REASONING_EFFORT) b.reasoning_effort = process.env.LLM_REASONING_EFFORT;
  return b;
}

async function post(payload, signal, timeoutMs) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.LLM_API_KEY}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(timeoutMs)]),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function* streamChat({ messages, tools, signal }) {
  const res = await post(body(process.env.LLM_MODEL, messages, { tools, stream: true, temperature: 0.4 }), signal, 30_000);
  const calls = [];
  let buf = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      const delta = JSON.parse(data).choices?.[0]?.delta ?? {};
      if (delta.content) yield { type: 'text', text: delta.content };
      for (const tc of delta.tool_calls ?? []) {
        // Gemini sends each call whole; OpenAI/Groq send pieces keyed by index.
        const i = tc.index ?? calls.length;
        const c = (calls[i] ??= { id: tc.id, name: '', args: '' });
        if (tc.id) c.id = tc.id;
        if (tc.function?.name) c.name += tc.function.name;
        if (tc.function?.arguments) c.args += tc.function.arguments;
        // Gemini 3 needs its thought signature sent back with the call on the next request.
        if (tc.extra_content) c.extra_content = tc.extra_content;
      }
    }
  }
  yield { type: 'done', toolCalls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` })) };
}

export async function describeImage(jpeg, prompt) {
  const res = await post(
    body(process.env.VISION_MODEL || process.env.LLM_MODEL, [
      {
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } },
        ],
      },
    ], { temperature: 0.2 }),
    undefined,
    12_000,
  );
  return (await res.json()).choices?.[0]?.message?.content?.trim() ?? '';
}
