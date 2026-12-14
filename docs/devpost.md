## Why

Floods in Indonesian cities rise fast, and the people who see the water first are usually out on the street. Reporting it means typing into an app with one hand while holding an umbrella with the other. Waspada lets you call a number and talk instead, in Indonesian or English.

## What happens on a call

1. You say what you see and where, for example "air sudah selutut di Jalan Dago" (the water is knee deep on Jalan Dago).
2. The agent finds the place on OpenStreetMap. Then, in parallel, it grabs a live frame from the nearest public city CCTV (666 cameras in Bandung, Yogyakarta and Semarang), reads the BMKG nowcast warnings whose polygons cover that point, and checks current rain from Open-Meteo.
3. Gemini describes the camera frame, and the agent tells you what the camera shows right now and whether an official warning is active.
4. It asks the few things responders need (how deep, can cars pass, is anyone in danger), files a structured report and reads you the report ID.
5. A small bridge posts the report to a WhatsApp group with the CCTV frame, a map link and the BMKG warning attached.

If anyone is in danger, the agent tells the caller to call 112 first. Waspada is not an emergency service.

## How it is built

- Twilio Conversation Relay handles the phone audio: Deepgram nova-3 for speech-to-text and Google Chirp 3 HD voices for en-US and id-ID. My server only exchanges text with it over a WebSocket.
- The server is a single Node.js process on Vercel. Fluid compute keeps the WebSocket open for the whole call. Reports and frames are stored in Upstash Redis.
- Gemini 3.5 Flash runs through its OpenAI-compatible API. Tokens stream straight into Conversation Relay `text` messages, so the caller hears the first words while the rest of the answer is still being generated.
- The model has four tools: `check_conditions`, `submit_report`, `set_language` and `end_call`.

## Interruptions and latency

- Barge-in: when Twilio sends `interrupt`, the server aborts the model stream and trims the assistant's last message in the history to what the caller actually heard (`utteranceUntilInterrupt`).
- If the caller talks over a running tool, the tool result is memoized for that call, so the lookup runs once and the history stays in a valid order.
- Before a slow lookup the agent says one short line ("One moment, I am checking the cameras and weather warnings there"), so the caller never sits in silence.
- The three nearest cameras are grabbed at the same time and the first frame wins. City streams take 4 to 8 seconds to open from a US server, so one slow camera doesn't hold up the answer.
- The caller can switch language mid-call by asking, or by pressing 1 for English and 2 for Bahasa Indonesia. The server sends a `language` message and the voice changes on the next sentence.

## Challenges

- The camera portals are three different city systems with three formats. Semarang publishes names but no coordinates, so its cameras are matched by name and only within 25 km of the city. An early version matched "Simpang Lima, Semarang" to a Bandung camera called "SP LIMA" 309 km away.
- BMKG warnings come as CAP XML polygons. The server checks point-in-polygon, with a 10 km margin for points just outside an edge.
- Gemini 3 needs its thought signature sent back with every tool call, or the next request fails.
- On the free Vercel plan a function stops after 300 seconds, so calls wrap up politely at 280 seconds.

## What I learned

The turn handling took more work than the prompt did. I also saw how uneven public data is: the BMKG feed is well structured, while each city's camera portal has its own quirks.

## What's next

More city camera portals, and an SMS path for people who have signal but no data.
