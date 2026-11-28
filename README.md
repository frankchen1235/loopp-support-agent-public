# Loopp Support

Loopp is a fictional online retailer. Its after-sales agent handles damaged deliveries, policy questions, simulated refunds and human review tickets. The four demo accounts and all orders, policies and amounts are synthetic.

## Run locally

Use Node.js 20.18 or newer.

~~~sh
npm ci
npm test
npm run build
npm start
~~~

Open [Loopp Support on localhost](http://localhost:3000). Chat works with the default local providers. The server starts an embedded PostgreSQL database with pgvector in the Git-ignored `.loopp-data` directory and initializes missing demo data. A browser refresh restores the account, conversation, pending quote and recorded actions. A demo session lasts 24 hours. Switching accounts starts a new session.

Copy `.env.example` to the Git-ignored `.env` to change settings. Set `LOOPP_DATA_DIR` to keep another local dataset, or `DATABASE_URL` to use a PostgreSQL server that supports pgvector. Run only one process against an embedded database directory. Stop the app before running the following commands against that directory.

~~~sh
npm run db:migrate
npm run db:seed
npm run db:ingest
npm run eval:rag -- tuning
npm run eval:rag -- holdout
npm run test:browser
~~~

Set `DEMO_BASE_DATE=2026-11-25` to reproduce the seeded calendar-day windows and use the same date at startup. Without an explicit date, date calculations use the current UTC date. Startup preserves previously seeded dates. Run `db:seed` to rebase fixture delivery and membership dates when you want a fresh walkthrough. Existing session refund and ticket rows remain available until their sessions expire.

For frontend development, run `npm run dev` alongside the Node server on port 3000.

## Demo paths

1. **Avery Park · Active Plus.** Send “My headphones arrived damaged yesterday. Can I get a refund?” The agent cites the Plus damage window and first-party refund rule and offers USD 29.00. Say or type “Yes, please refund it.” During voice playback, interrupt and ask “What’s the refund reference?” End voice and check the same reference in chat. Refresh and ask for it again. Repeating confirmation returns the original receipt.
2. **Jordan Lee · Standard.** Send the same damage request. The delivery is 18 days old and beyond the inclusive 14-day window. Casey Chen has an expired Plus membership and an order exactly 14 days old, so the same Standard rule permits a quote.
3. **Morgan Diaz · Marketplace.** Send the damage request to receive a human review ticket. In **Turn details**, select **Order lookup failure** and send another message. The trace shows the failed attempt and the successful retry in the same conversation.

For the seeded refund, on Avery’s account ask “What is the refund status for ORD-1005?” The existing reference is `RF-DEMO1005`.

## Conversation and safeguards

React reads sequenced chat events from a POST/SSE response. The same-origin voice WebSocket forwards partial transcripts for display and calls the same server-side turn handler only on final transcripts. The handler verifies the account, selects a bounded workflow, checks order ownership, retrieves scoped policy evidence, then uses verified facts to compose the reply. The optional OpenAI text adapter supplies a structured intent and response style. Server rules control policy conclusions, amounts and write permissions.

Quotes expire after ten minutes and bind the session, order line, paid cents, currency and active policy versions and hashes. A refund transaction checks those fields again against the current facts under the same lock used by ingestion. A unique session/order-line key prevents duplicate simulated refunds. Both the next turn and the session endpoint can recover a committed receipt after SSE or playback is interrupted. The browser stops and clears queued audio on barge-in. Server audio telemetry records playback separately from the business outcome.

The trace shows completed and failed tools, sanitized error reasons, redacted input length and topics, citations, retrieval scores, first event, first answer and turn duration. Voice adds time from the end of an utterance to the first playable PCM, audio duration and playback status. Provider token counts use the API response when available. Set the optional price variables in `.env.example` to display text and audio estimates. Audio estimates use submitted/streamed PCM seconds and configured per-minute rates. Pricing and cost components unavailable from the provider are shown as unavailable.

## Retrieval and evaluation

The English policy corpus is versioned with structured scope and authorization rules. Markdown chunks follow heading boundaries and split at paragraphs near 280 words for longer sections. Short sections stay intact. The index stores document, version, section, content hash and embedding model. Re-importing skips unchanged embeddings, updates changed chunks and evicts stale chunks. Publish changes to the policy terms and rule fields together under a new policy version.

Retrieval filters active policies using the verified effective membership and seller scope before ranking by exact cosine similarity in pgvector. The default local provider uses lexical and hand-authored concept vectors. The damage path requires sufficient similarity for both the membership window and the refund authority. Missing, inapplicable and conflicting evidence cannot authorize a refund.

| Offline evaluation at threshold 0.41 | Expected decisions | Eligible clause hits | Appropriate escalations | Incorrect auto-approvals |
| --- | ---: | ---: | ---: | ---: |
| Tuning set | 15/15 | 11/11 | 4/4 | 0 |
| Holdout set | 15/15 | 10/10 | 6/6 | 0 |

Out-of-domain prompts and wrong seller scopes are included. The tuning grid compared 0.35, 0.41, 0.48 and 0.55. The first two scored 15/15. The latter two scored 8/15 with excessive escalation. The 0.41 threshold is calibrated for this small English demo corpus and its local embedding provider. Holdout cases share policies and scenarios with the tuning set, so the results measure this workflow with different phrasing and boundary cases. Wrong approvals count eligibility decisions that would expose a quote. The database still requires explicit user confirmation.

## Provider and deployment acceptance

Set `OPENAI_API_KEY` in the server environment to enable live voice. With a valid key, set `LOOPP_TEXT=openai` for structured text routing and `LOOPP_EMBEDDINGS=openai` for provider embeddings. Each can be enabled independently. Startup indexes chunks for the configured embedding model. `LOOPP_EMBEDDING_THRESHOLD` initially defaults to 0.60 for OpenAI embeddings and requires calibration with the chosen model. See [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat) and [OpenAI embeddings](https://developers.openai.com/api/docs/guides/embeddings).

The [Render Blueprint](https://render.com/docs/infrastructure-as-code) defines a free Node web service and a free PostgreSQL 17 database. It injects the database's private connection string into `DATABASE_URL` and limits the database to private connections. The Blueprint pins the synthetic evaluation date to `2026-11-25` so the demo order ages and eligibility cases stay reproducible. Render's free database expires after 30 days. [Blueprint reference](https://render.com/docs/blueprint-spec) · [Render PostgreSQL extensions](https://render.com/docs/postgresql-extensions) · [Free service limits](https://render.com/docs/free)

For the initial rollout, connect the private repository in Render and use the `codex/render-demo` branch for the Blueprint. Start that branch at Day 1 commit `8fb79abc9c2b2b2d081276357883041bb90b80a6` and check the hosted homepage, accounts and health. Fast-forward the same branch to the full release and sync the Blueprint to add the database. Full application startup runs migrations, seeds missing demo rows and ingests policies. The hosted service requires `DATABASE_URL`, and `/api/health` should return `dataReady: true` and `database: "postgres"`.

Run the deployment acceptance check against the HTTPS URL shown by Render, using a fresh Chrome context and the synthetic demo accounts:

```sh
npm run test:deploy -- https://<your-service>.onrender.com
```

The check verifies the HTTPS session cookie, SSE events, citations, confirmed refund, refresh and duplicate confirmation, marketplace escalation, policy decline, all four injected read/model faults and visible trace metrics. To run it against a local server, pass its loopback URL. A loopback server backed by PostgreSQL takes a second argument of `postgres`. The OpenAI key is optional for these checks. Add `OPENAI_API_KEY` in the web service's **Environment** when ready for the final microphone, WSS, transcription, TTS and barge-in acceptance.

The local deployment check passed against PostgreSQL 17.12 with pgvector 0.8.7. Startup applied three migrations and loaded eight policy chunks. Repeating ingestion re-embedded zero chunks. Chrome verified the text flows and fault recovery, and the database contained one refund after confirmation, repetition and reload.

The [hosted demo](https://loopp-support-agent.onrender.com) passed the Day 1 HTTPS smoke check and the full Chrome deployment check using Render PostgreSQL. The first full startup ran before the Blueprint populated `DATABASE_URL` and safely failed. Once the database binding synced, the release passed readiness, secure session cookies, SSE, cited decisions, idempotent refunds, escalation and fault recovery.

After configuring the service key, the hosted WSS connection and OpenAI realtime transcription handshake passed. A hosted Chrome check with synthesized input received 5.15 seconds of OpenAI speech and recorded completed browser playback. Using a physical microphone, the project owner confirmed Avery's USD 29.00 simulated refund, observed the playback interruption in the interface, and retrieved the same refund reference in a follow-up.

Local automated tests cover repeated ingestion, policy and price boundaries, session isolation, explicit confirmation, duplicate requests, failures and retries, and the chat-to-voice receipt flow through simulated STT and TTS. The Chromium check uses an installed Google Chrome (or `CHROME_PATH`), synthesized microphone input, and mocked provider responses. It covers permission-denial recovery, chat quotation, spoken confirmation, playback interruption, receipt lookup after reload, marketplace review and fault recovery.

### Loom outline

Use English and show the screen and camera for a 3–5 minute recording. Spend about 25 seconds introducing the store and shared turn flow. Spend around two minutes on Avery’s chat quote, spoken confirmation, barge-in and the same receipt in chat. Finish with Morgan’s ticket and a one-shot tool failure in **Turn details**. The delivery email needs the authorized private GitHub link, working HTTPS demo and recording links.
