# Loopp Support

Loopp is a fictional SaaS product for a customer support AI assessment. The Day 1 starter includes a React support workspace, fictional account and policy fixtures, and a live voice spike. Chat gives a local acknowledgment. Voice transcribes speech and reads a fixed test reply. Account verification, RAG, and refund tooling are future milestones.

## Run locally

Use Node.js 20.18 or newer.

```sh
npm ci
npm test
npm run build
npm start
```

Open http://localhost:3000. To enable live voice, copy `.env.example` to `.env`, set `OPENAI_API_KEY`, then restart Node. The server keeps the key out of the browser. For frontend development, run `npm run dev` in another terminal while the Node server runs.

## Exercise the voice spike

1. In a current Chromium browser, select **Start voice**, allow microphone access, and wait for **Listening**.
2. Say “I'd like help with my latest invoice” and pause. Look for the transcript and the **Speaking** state. The waveform follows the microphone or playback level.
3. Speak again while the assistant is talking. Playback should stop and the message should show **playback interrupted**. The next utterance should transcribe. **Stop playback** also interrupts while keeping the mic active.
4. End voice and try the text composer. The current tab retains its conversation while switching modes.

The browser sends 24 kHz mono PCM over a same-origin WebSocket. The Node relay sends that audio to realtime transcription, forwards partial and final events, and requests streamed PCM speech for the fixed reply. Browser-side speech detection commits each utterance after a pause and immediately cancels locally queued audio on interruption. Headphones help isolate the voice path during testing.

## Fixtures

Four synthetic accounts in `fixtures/accounts.json` cover an eligible Pro refund, an expired Basic refund window, a locked annual agreement, and an already-refunded invoice. Eight Markdown policies in `fixtures/policies/` carry document ID, title, tier, topic, and version metadata. They are ready for heading-based ingestion. Invoice ages are relative fixtures so the scenarios remain reproducible.

## Deployment

Import this repo as a [Render Blueprint](https://render.com/docs/infrastructure-as-code). The included `render.yaml` creates a free Node web service, builds the client with `npm run build`, and checks `/api/health`. Authorize Render to read the private repository. Add `OPENAI_API_KEY` in the service environment to enable voice, then run the voice check on the HTTPS URL. Health reports whether a key is configured. Live provider access is verified by completing a voice turn.
