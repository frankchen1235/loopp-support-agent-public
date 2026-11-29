# Loopp Support

Loopp is a fictional online retailer. Its after-sales agent handles damaged deliveries, policy questions, simulated refunds and human review tickets. The three demo accounts and all orders, policies and amounts are synthetic.

## Live demo

- [Customer workspace](https://loopp-support-agent.onrender.com/) for chat, live voice, and saved requests.
- [Demo observer](https://loopp-support-agent.onrender.com/demo) for live Agent activity and turn replay.
- [Staff desk](https://loopp-support-agent.onrender.com/admin) for reviewing and replying to requests. Sign in with the staff access key provided by the demo owner.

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

1. **Avery Park · Active Plus.** Send “My headphones arrived damaged. Can I get a refund?” Choose from the numbered options by order number, product name or position. “The first one, please” selects Wave headphones for USD 29.00. “1007,” “the second one,” and “the Trail pair” select Trail headphones for USD 45.00. The quote cites the Plus damage window and first-party refund rule. Say or type “Yes, please refund it.” During playback, interrupt and ask “What’s the refund reference?” Refresh and check the same reference in chat. Repeating confirmation returns the original receipt.
2. **Jordan Lee · Standard.** Send the same damage request. The delivery is 18 days old and beyond the inclusive 14-day window. The automated tests also check that an expired Plus membership uses the Standard window and qualifies at exactly 14 days.
3. **Morgan Diaz · Marketplace.** Send the damage request. On **Demo observer**, find the Review Agent’s request for seller terms, the Policy Agent’s targeted recheck, and the support ticket when no seller-specific clause is available. Select **Order lookup failure** and send another message to see an independent lookup retry in the same turn.

For the seeded refund, on Avery’s account ask “What is the refund status for ORD-1005?” The reply says the Pocket speaker was already refunded and gives the existing reference `RF-DEMO1005`.

To try a different product, ask about a damaged Studio keyboard on Avery’s account. Its USD 79.00 price exceeds the automatic refund limit of USD 50.00, so the Refund Agent creates a support ticket.

For a refund request with no product or reason, send “I want a refund.” The Refund Agent lists the account’s delivered orders. Choose an option and say what happened. For example, “The Trail pair, please” followed by “It arrived damaged” reaches the damage policy check, while “I changed my mind” opens a review ticket. Selection and the refund reason carry across chat and voice.

To see the top-level dispatch, open **Demo observer** and ask “Where is my order?”. The router selects the reserved Order & Delivery endpoint. Asking for a damaged-item refund selects the Refund Agent. A policy question selects the Policy FAQ Agent.

## Saved requests and the staff desk

Each request has a persistent ID and keeps its transcript, selected order, and refund state across browser sessions. Open **Save or resume a request**, create a resume code, and paste that code into the same panel on another device. Creating a replacement code invalidates the old code for new sign-ins. Treat the code like a password. Starting a new request or selecting a demo account creates a separate request.

To enable the staff desk, set `LOOPP_ADMIN_KEY` in the server environment to a strong random value of 24 characters or more, then restart the server. Open `/admin` and sign in with that key. The queue shows requests with conversation history. Open a request to view the transcript, the order, any escalation tickets, and the status history. Send a reply or update the status. A request in human review sends customer follow-ups to the staff desk. Staff can return it to the AI by setting it to **Open**. Customers see staff replies in their resumed conversation.

The demo uses fictional accounts and a shared staff key. Customer access is granted by the resume code instead of the demo account selector. The customer page refreshes human-review requests when idle. The first release uses the existing chat and voice streams and keeps notification delivery inside the workspace.

## Demo observer

Open **Demo observer** from the customer workspace or visit `/demo`. Send a chat message or start a voice turn on the same page. The diagram highlights the active Agent, and the timeline shows dispatch, order selection, policy checks, retries, and handoff events as they happen. The request status stays visible above the conversation. Open **Turn details** here for original traces, usage metrics, or fault injection.

For a recording, ask for a refund on Avery Park’s account to show order selection. Use Morgan Diaz’s marketplace order to show the Review Agent requesting a policy recheck and the handoff to staff. Select a finished turn to scrub through its saved steps or play them at a readable pace. **Follow live** returns to the current conversation.

## V3 architecture

Request understanding resolves the user’s intent and session context. The Request Router dispatches to the Refund, Policy FAQ, Order & Delivery, or general support endpoint. Order & Delivery is reserved. An endpoint may return a reason for reassignment before business execution. The router permits one reassign attempt per turn and records the handoff in **Turn details**. Short confirmations and an order selection during an active claim use the stored refund context.

Inside the Refund Agent, the Policy Agent assesses evidence for the verified order and membership tier. The Review Agent checks the proposed refund against the order and clauses. Incomplete evidence triggers one targeted recheck. A verified reporting deadline gives a deterministic decline for a late claim. The refund transaction revalidates the stored quote after the customer confirms.

| Layer | Loopp implementation |
| --- | --- |
| L1 · Application | React chat over SSE, voice over WebSocket, business endpoints and **Turn details**. Final speech transcripts enter the shared turn handler. |
| L2 · Agent Orchestration | Request understanding and domain dispatch in `server/routing.mjs`. The Refund Agent in `server/refund.mjs` delegates assessment and independent review to `server/orchestration.mjs`. |
| L3 · Agent Runtime | Session and turn leases in `server/agent.mjs`, bounded tool execution in `server/runtime.mjs`, and stored refund workflow state. Attempts, decisions and timeouts are recorded by turn. |
| L4 · Capabilities | Account-scoped order lookup, policy RAG, deterministic eligibility evaluation, simulated refund transaction and escalation tickets. Only server-side workflows can execute writes. |
| L5 · Models | Separate structured instructions for intent, policy assessment and review when using OpenAI text. Local rule implementations enable offline execution and testing. OpenAI Realtime transcription and streaming TTS power live voice. |
| L6 · Data | PostgreSQL and pgvector hold the demo accounts, purchase history, document versions, conversations, pending quotes, receipts, tickets and traces. Embedded PGlite supports the same local workflows. |

Routing selects the domain. Orchestrator–Workers handles the scoped damage claim, Evaluator–Optimizer handles the review and targeted policy recheck, and Sequential Workflow governs the refund transaction. The customer’s description and verified order form the damage report.

## Continuous voice

Final transcripts enter the same Request Router as chat. All business replies can go back through streaming TTS. When a connection reaches its time or audio budget, the browser waits for the active utterance and reply to finish, replaces the socket, and continues on the same support session and microphone. An interrupted connection can retry twice. Any interrupted utterance is identified on screen and must be repeated by the customer. The session restores any saved replies or refund receipts. Escalation creates a human support ticket and reads its reference aloud.

## Conversation and safeguards

Quotes expire after ten minutes and bind the session, order line, paid cents, currency and active policy versions and hashes. A refund transaction checks those fields again against the current facts under the same lock used by ingestion. A unique session/order-line key prevents duplicate simulated refunds. Both the next turn and the session endpoint can recover a committed receipt after SSE or playback is interrupted. The browser stops and clears queued audio on barge-in. Server audio telemetry records playback separately from the business outcome.

The trace shows completed and failed tools, sanitized error reasons, redacted input length and topics, citations, retrieval scores, first event, first answer and turn duration. OpenAI-backed steps display the prompt template, system instructions and input field names. Voice adds time from the end of an utterance to the first playable PCM, streaming duration and playback status. Text costs use reported tokens at standard uncached rates. Voice estimates use submitted or delivered PCM duration, with USD 0.017 per transcription minute and an approximate USD 0.015 per generated speech minute for the default models. The optional price variables in `.env.example` override these estimates. Models without a configured rate and calls without reported usage show unavailable. [OpenAI text pricing](https://developers.openai.com/api/docs/models/compare?model=gpt-4o-mini) · [Transcription model pricing](https://developers.openai.com/api/docs/models/gpt-live-transcribe) · [Speech model pricing](https://developers.openai.com/api/docs/models/gpt-4o-mini-tts)

## Retrieval and evaluation

The English policy corpus is versioned with structured scope and authorization rules. Markdown chunks follow heading boundaries and split at paragraphs near 280 words for longer sections. Short sections stay intact. The index stores document, version, section, content hash and embedding model. Re-importing skips unchanged embeddings, updates changed chunks and evicts stale chunks. Publish changes to the policy terms and rule fields together under a new policy version.

Retrieval filters active policies using the verified effective membership and seller scope before ranking by exact cosine similarity in pgvector. The default local provider uses lexical and hand-authored concept vectors. The damage path requires sufficient similarity for both the membership window and the refund authority. Missing or conflicting evidence sends the request for human review. Policy FAQ questions without a sufficiently relevant match also create a review ticket.

| Offline evaluation at threshold 0.41 | Expected decisions | Eligible clause hits | Appropriate escalations | Incorrect auto-approvals |
| --- | ---: | ---: | ---: | ---: |
| Tuning set | 15/15 | 11/11 | 4/4 | 0 |
| Holdout set | 15/15 | 10/10 | 6/6 | 0 |

Out-of-domain prompts and wrong seller scopes are included. The tuning grid compared 0.35, 0.41, 0.48 and 0.55. The first two scored 15/15. The latter two scored 8/15 with excessive escalation. The 0.41 threshold is calibrated for this small English demo corpus and its local embedding provider. Holdout cases share policies and scenarios with the tuning set, so the results measure this workflow with different phrasing and boundary cases. Wrong approvals count eligibility decisions that would expose a quote. The database still requires explicit user confirmation.

## Provider and deployment acceptance

Set `OPENAI_API_KEY` in the server environment to enable live voice. Set `LOOPP_TEXT=openai` for structured request understanding and the Policy and Review Agents. `LOOPP_EMBEDDINGS=openai` is an independent option. Startup indexes chunks for the configured embedding model. `LOOPP_EMBEDDING_THRESHOLD` initially defaults to 0.60 for OpenAI embeddings and requires calibration with the chosen model. [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs?api-mode=chat) · [OpenAI embeddings](https://developers.openai.com/api/docs/guides/embeddings)

The [Render Blueprint](https://render.com/docs/infrastructure-as-code) defines a free Node web service and a free PostgreSQL 17 database. It injects the database's private connection string into `DATABASE_URL` and limits the database to private connections. The Blueprint pins the synthetic evaluation date to `2026-11-25` so the demo order ages and eligibility cases stay reproducible. Render's free database expires after 30 days. [Blueprint reference](https://render.com/docs/blueprint-spec) · [Render PostgreSQL extensions](https://render.com/docs/postgresql-extensions) · [Free service limits](https://render.com/docs/free)

Connect the repository in Render and select the branch you want to demonstrate. Set `LOOPP_TEXT=openai` and `OPENAI_API_KEY` in the service environment for live voice and text telemetry. Application startup runs migrations, seeds missing demo rows and ingests policies. The hosted service requires `DATABASE_URL`, and `/api/health` should return `dataReady: true`, `database: "postgres"` and `voiceEnabled: true`.

Run the deployment acceptance check against the HTTPS URL shown by Render, using a fresh Chrome context and the synthetic demo accounts:

```sh
npm run test:deploy -- https://<your-service>.onrender.com
```

The check verifies the HTTPS session cookie, SSE events, citations, confirmed refund, refresh and duplicate confirmation, marketplace escalation, policy decline, all four injected read/model faults and visible trace metrics. To run it against a local server, pass its loopback URL. A loopback server backed by PostgreSQL takes a second argument of `postgres`. The OpenAI key is optional for these checks. Add `OPENAI_API_KEY` in the web service's **Environment** when ready for the final microphone, WSS, transcription, TTS and barge-in acceptance.

The local deployment check passed against PostgreSQL 17.12 with pgvector 0.8.7. Startup applied three migrations and loaded eight policy chunks. Repeating ingestion re-embedded zero chunks. Chrome verified the text flows and fault recovery, and the database contained one refund after confirmation, repetition and reload.

V2 passed the same local deployment check against a fresh PostgreSQL 17.12 and pgvector 0.8.7 container. The V2 checks also verified the second order selection, a single refund after repeated confirmation, and one marketplace policy recheck followed by a ticket.

The hosted v1 release passed the Day 1 HTTPS smoke check and the full Chrome deployment check using Render PostgreSQL. The first full startup ran before the Blueprint populated `DATABASE_URL` and safely failed. Once the database binding synced, the release passed readiness, secure session cookies, SSE, cited decisions, idempotent refunds, escalation and fault recovery.

After configuring the service key, the hosted WSS connection and OpenAI realtime transcription handshake passed. A hosted Chrome check with synthesized input received 5.15 seconds of OpenAI speech and recorded completed browser playback. Using a physical microphone, the project owner confirmed Avery's USD 29.00 simulated refund, observed the playback interruption in the interface, and retrieved the same refund reference in a follow-up.

Local automated tests cover order disambiguation, scoped policy and price boundaries, the Review Agent’s veto, the single recheck limit, explicit confirmation, duplicate requests and the chat-to-voice receipt flow. The Chromium check uses Google Chrome (or `CHROME_PATH`), synthetic microphone input and mocked STT/TTS. It exercises order selection, permission-denial recovery, spoken confirmation, playback interruption, receipt lookup after reload, marketplace review and fault recovery.

V3 local acceptance exercised a wrong domain assignment followed by one reassignment. A Chrome check with synthetic speech and real OpenAI services selected an order by voice, waited for automatic socket renewal, and confirmed the same saved quote on the new connection. The browser opened the microphone once, and the session recorded one simulated refund. The final check on PostgreSQL 16.14 with pgvector 0.8.2 also verified live prompt traces, reported text tokens, voice cost estimates, playback interruption and retrieval of the original receipt.

### Loom outline

Use English and show the screen and camera for a 3–5 minute recording. Spend about 25 seconds introducing the store and shared turn flow. Then show Avery’s order selection, quoted amount, spoken confirmation, barge-in and receipt lookup in chat. Finish with Morgan’s Policy Agent and Review Agent handoff, targeted recheck and ticket in **Demo observer**. The delivery email needs the authorized private GitHub link, working HTTPS demo and recording links.
