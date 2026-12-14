# Waspada: flood and road hotline for Indonesia

Waspada ("stay alert" in Indonesian) is a phone hotline for reporting floods, traffic jams, damaged roads and fallen trees. You call, say what is happening and where, in English or Bahasa Indonesia. While you are still on the line, the agent pulls a live frame from the nearest public traffic camera, reads it with a vision model, checks BMKG severe-weather warnings for that spot and the current rain, and tells you what it found. Then it files a structured report, with the camera frame, to a responders WhatsApp group and to a public live board.

Built on Twilio Conversation Relay for the Twilio Voice AI Hackathon (Track 1).

## Why

Every rainy season, Indonesian cities flood street by street. People share what they see in scattered WhatsApp groups, mostly as voice notes and blurry photos, and nobody can tell if a report from two hours ago still holds. The same cities run hundreds of open traffic cameras, and BMKG publishes weather warnings with map polygons throughout the day. With Waspada, a caller names a place in plain words and the report that comes out has coordinates, a camera frame taken during the call with a short description of it, and the BMKG warning for that area if there is one.

## What the call does

1. Greets in the caller's likely language (Indonesian for +62 numbers, English otherwise). Either language works at any point: the agent switches speech recognition and voice mid-call when you switch. Keys 1 and 2 also switch.
2. Asks what and where, one question at a time. Interrupt whenever you like: the agent stops talking, keeps only the part you actually heard in its memory, and answers the new thing.
3. Looks the place up (OpenStreetMap), then in parallel grabs a frame from the nearest public CCTV (Bandung, Yogyakarta, Semarang), describes it with a vision model, checks BMKG nowcast warnings covering that point, and gets the current rain from Open-Meteo. A short spoken filler covers the 3-5 seconds this takes.
4. Tells you what the camera shows now and whether BMKG has an active warning there, then asks what is still missing: water depth (ankle, knee, waist), whether the road is passable, whether anyone is in danger.
5. Files the report and reads back a report number. If someone is trapped or hurt, it tells the caller to call 112 first.

## Architecture

```mermaid
flowchart LR
  caller([Caller: phone or browser]) -- PSTN / Voice JS SDK --> twilio[Twilio Voice]
  twilio -- "POST /voice (signed)" --> server
  server -- "TwiML: Connect + ConversationRelay" --> twilio
  twilio <-- "WebSocket /relay: prompt, interrupt, dtmf / text tokens, language, end" --> server
  subgraph server [Waspada server, Node.js on Vercel]
    session[CallSession: streaming turns, barge-in, tool loop]
    tools[Tools: check_conditions, submit_report, set_language, end_call]
    store[(Reports + CCTV frames)]
  end
  session <--> llm[LLM, OpenAI-compatible API: Gemini by default]
  tools --> osm[OpenStreetMap Nominatim]
  tools --> cctv[City CCTV portals, ffmpeg frame grab]
  tools --> vision[Vision model describes the frame]
  tools --> bmkg[BMKG nowcast CAP alerts]
  tools --> meteo[Open-Meteo rain]
  store --> board[Public live board /]
  bridge[WhatsApp bridge on the Hermes host] -- "GET /api/bridge/pending (token)" --> store
  bridge -- "hermes send + frame" --> wa([Responders WhatsApp group])
```

Conversation Relay does speech-to-text (Deepgram nova-3, en-US and id-ID) and text-to-speech (Google Chirp 3 HD voices for both languages), turn-taking and barge-in detection. The server only exchanges text with it:

- Reply tokens are streamed to Twilio as the model produces them, so speech starts on the first words.
- On an `interrupt` message the model request is aborted and the half-spoken reply is cut to `utteranceUntilInterrupt`, so the model's memory matches what the caller really heard.
- A tool that is still running when the caller interrupts finishes in the background; the next turn reuses its result instead of grabbing the camera again.
- Language switches go out as a `language` message and every text token carries `lang`.
- `end` is sent after the goodbye has had time to play; `handoffData` carries the report number.

## Code map

| Path | What it does |
|---|---|
| `src/server.js` | HTTP + WebSocket server: Twilio webhooks with signature check, one-time WebSocket tickets, call limits, live board API, bridge API, browser-call tokens |
| `src/call.js` | One call: message handling, streamed turns, interruption, tool loop |
| `src/llm.js` | Streaming client for any OpenAI-compatible chat API, plus image description |
| `src/tools.js` | Tool schemas and implementations |
| `src/sources/` | CCTV portals and frame grab, BMKG CAP parsing and point-in-polygon, geocoding and rain |
| `src/reports.js` | Report and frame store |
| `public/index.html` | Live board and "call from browser" buttons |
| `bridge/whatsapp-bridge.mjs` | Pulls new reports and posts them to WhatsApp through a [Hermes](https://github.com/NousResearch/hermes-agent) agent |
| `test/` | `node --test`: conversation flow with a scripted model, interruption cases, sources |

## Run it

Requirements: Node 22+, ffmpeg, a Twilio account with Conversation Relay enabled (Console > Voice > Settings: accept the AI/ML features addendum), a phone number, and an API key for an OpenAI-compatible model (Gemini free tier works).

```bash
cp .env.example .env    # fill in the values
npm install
npm test
node --env-file=.env src/server.js
```

Point the phone number's "A call comes in" webhook to `POST https://<your-host>/voice`. For browser calls, create a TwiML App with the same Voice URL, an API key, and set `TWIML_APP_SID`, `TWILIO_API_KEY`, `TWILIO_API_SECRET`.

It runs on Vercel as one Node function with Fluid compute, which keeps the Conversation Relay WebSocket open for the length of a call (`vercel.json`; Hobby caps a function at 300 s, so calls end at 280 s). Reports and CCTV frames live in Upstash Redis, which the Vercel marketplace integration sets up through `KV_REST_API_URL` and `KV_REST_API_TOKEN`. Without those variables the store falls back to memory, which is fine for local runs. Docker also works: `docker build -t waspada . && docker run --env-file .env -p 8080:8080 waspada`.

WhatsApp forwarding runs next to the Hermes agent:

```bash
WASPADA_URL=https://<your-host> BRIDGE_TOKEN=... WA_TARGET=whatsapp:<group-id>@g.us npm run bridge
```

## Testing it (for judges)

See the Devpost page for the phone number. Try:

- "There's a flood on Jalan Pasteur in Bandung, the water is up to my knees."
- "Traffic is stuck near Malioboro in Yogyakarta."
- Start in English, then switch: "Bisa pakai bahasa Indonesia?"
- Interrupt the agent in the middle of a sentence and change the place.

Your report shows up on the live board within a few seconds, with the camera frame the agent looked at.

## Limits

- CCTV coverage is the three cities with open camera portals. Elsewhere the agent says there is no camera and still checks BMKG and rain.
- Camera frames show one moment. The agent says which camera and how far away it is, and does not guess beyond what the frame shows.
- It is not an emergency service. It sends people in danger to 112.

## Data sources

Pelindung (Diskominfo Kota Bandung), CCTV Pemkot Yogyakarta, Pantau Semar (Dishub Kota Semarang), BMKG Peringatan Dini Cuaca, OpenStreetMap Nominatim, Open-Meteo. All public; Waspada only reads them.

## License

MIT
