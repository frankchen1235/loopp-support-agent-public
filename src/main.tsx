import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { VoiceSession, type VoicePhase } from './voice';
import { ApiError, api, chat, requestStatusLabels, type Account, type Message, type Snapshot, type TurnEvent } from './client';
import { Admin } from './admin';
import './styles.css';

const welcome = 'Ask about a damaged delivery, a return policy, or the status of a refund.';
const peaks = [0.25, 0.4, 0.65, 0.42, 0.8, 0.59, 0.95, 0.7, 1, 0.55, 0.78, 0.39, 0.6, 0.3, 0.2];
const toolNames: Record<string, string> = {
  verifyAccount: 'Verify account', selectNextStep: 'Identify request', getOrder: 'Find order',
  searchPolicies: 'Search support policies', issueMockRefund: 'Submit simulated refund',
  createEscalationTicket: 'Open support ticket', checkRefundCommit: 'Check saved refund',
  assessDamagePolicy: 'Assess damage policy', reviewDamageProposal: 'Review refund proposal',
  routeRequest: 'Route to support agent',
};
const agentNames: Record<string, string> = {
  supervisor: 'Supervisor', policy: 'Policy Agent', review: 'Review Agent',
  reasoning: 'Request understanding', router: 'Request Router', refund: 'Refund Agent', faq: 'Policy FAQ Agent',
  orders: 'Order & Delivery Agent', support: 'General support',
};
const decisions: Record<string, string> = {
  apply: 'Apply scoped evidence', 'missing-evidence': 'Evidence missing',
  accept: 'Accept proposal', recheck: 'Request policy recheck', refer: 'Refer to human review',
};

function stepLabel(tool: string, agent: unknown) {
  const name = typeof agent === 'string' ? agentNames[agent] : undefined;
  const label = toolNames[tool] ?? tool;
  return name ? name + ' · ' + label : label;
}

function traceDecision(tool: string, detail: Record<string, unknown> | null) {
  if (tool === 'routeRequest' && typeof detail?.target === 'string') {
    const name = agentNames[detail.target] ?? detail.target;
    return (detail.from ? 'Reassigned to ' : 'Assigned to ') + name + (detail.available === false ? ' (reserved)' : '');
  }
  if (tool === 'searchPolicies' && detail?.feedback) return 'Targeted policy recheck';
  const decision = detail?.decision;
  return typeof decision === 'string' ? decisions[decision] : undefined;
}

function App() {
  const voice = useRef<VoiceSession>(null);
  const chatRequest = useRef<AbortController>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const seen = useRef(new Set<string>());
  const epoch = useRef(0);
  const reload = useRef(0);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('Mic off');
  const [level, setLevel] = useState(0);
  const [microphoneId, setMicrophoneId] = useState('');
  const [microphone, setMicrophone] = useState<{ label: string; inputs: MediaDeviceInfo[] }>({ label: '', inputs: [] });
  const [messages, setMessages] = useState<Message[]>([]);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [steps, setSteps] = useState<{ key: string; tool: string; status: string; agent?: string }[]>([]);
  const [traceId, setTraceId] = useState('');
  const [resumeInput, setResumeInput] = useState('');
  const [resumeCode, setResumeCode] = useState('');
  const [creatingCode, setCreatingCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const requestStatus = snapshot?.request.status;
  const resolved = requestStatus === 'RESOLVED';

  function store(next: Snapshot) {
    setSnapshot(next);
    setMessages((previous) => {
      const ids = new Set(next.messages.map((message) => message.turn_id + message.role));
      const merged = [
        ...next.messages.map((saved) => ({ ...saved,
          interrupted: previous.find((old) => old.turn_id === saved.turn_id && old.role === saved.role)?.interrupted })),
        ...previous.filter((message) => message.draft && !ids.has(message.turn_id + message.role)),
      ];
      return merged.length === previous.length && merged.every((item, index) => {
        const old = previous[index];
        return item.turn_id === old.turn_id && item.role === old.role && item.text === old.text &&
          item.draft === old.draft && item.interrupted === old.interrupted;
      }) ? previous : merged;
    });
  }

  async function refresh(version = epoch.current) {
    const ticket = ++reload.current;
    try {
      const next = await api<Snapshot>('/api/session');
      if (version === epoch.current && ticket === reload.current) store(next);
    } catch {
      // The active stream can still deliver the response. Manual retry restores saved state.
    }
  }

  useEffect(() => {
    let active = true;
    async function initialize() {
      try {
        const [health, items] = await Promise.all([api<{ voiceEnabled: boolean }>('/api/health'), api<Account[]>('/api/accounts')]);
        if (!active) return;
        setVoiceEnabled(health.voiceEnabled);
        setAccounts(items);
        const next = await api<Snapshot>('/api/session').catch((error) => {
          if (!(error instanceof ApiError) || error.status !== 404) throw error;
          return items.length ? api<Snapshot>('/api/session', { accountId: items[0].id }) : null;
        });
        if (active && next) store(next);
      } catch {
        if (active) setNotice('Could not load the support workspace. Refresh to try again.');
      }
    }
    void initialize();
    return () => {
      active = false;
      chatRequest.current?.abort();
      voice.current?.stop();
    };
  }, []);

  useEffect(() => {
    const list = conversation.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages, steps]);

  useEffect(() => {
    if (!requestStatus || requestStatus === 'OPEN' || busy || switching || phase !== 'Mic off') return;
    const update = () => { if (document.visibilityState === 'visible') void refresh(); };
    const timer = window.setInterval(update, 5000);
    window.addEventListener('focus', update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', update);
    };
  }, [requestStatus, busy, switching, phase]);

  function message(id: string, role: Message['role'], text: string, append = false, partial = false) {
    setMessages((previous) => {
      const found = previous.find((item) => item.turn_id === id && item.role === role);
      if (!found) return [...previous, { turn_id: id, role, text, draft: partial }];
      return previous.map((item) => item === found
        ? { ...item, text: append ? item.text + text : text, draft: partial }
        : item);
    });
  }

  function eventReceived(event: TurnEvent, version: number) {
    if (version !== epoch.current) return;
    if (event.sequence !== undefined) {
      const id = event.turnId + ':' + event.sequence;
      if (seen.current.has(id)) return;
      seen.current.add(id);
    }
    if (event.type === 'answer.delta' && event.text) message(event.turnId, 'assistant', event.text, true);
    if (event.type === 'turn.completed' || event.type === 'playback.updated') void refresh(version);
    if (event.type === 'turn.error') setNotice(event.message ?? 'The turn could not finish.');
    if (event.tool) {
      const key = event.turnId + ':' + event.step;
      const step = { key, tool: event.tool, status: event.type.slice(5), agent: event.agent };
      setSteps((previous) => [...previous.filter((item) => item.key !== key), step].sort((a, b) =>
        Number(a.key.split(':').at(-1)) - Number(b.key.split(':').at(-1))).slice(-12));
      setTraceId(event.turnId);
    }
  }

  async function switchRequest(path: string, data: object) {
    if (switching) return;
    setSwitching(true);
    setNotice('');
    epoch.current += 1;
    chatRequest.current?.abort();
    voice.current?.stop();
    setBusy(false);
    try {
      const next = await api<Snapshot>(path, data);
      setResumeCode('');
      setResumeInput('');
      setCopied(false);
      seen.current.clear();
      setSteps([]);
      setTraceId('');
      setDraft('');
      setMessages([]);
      store(next);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not open the support request.');
    } finally {
      setSwitching(false);
    }
  }

  async function createResumeCode() {
    if (!snapshot || creatingCode || switching) return;
    const version = epoch.current;
    setCreatingCode(true);
    setNotice('');
    setCopied(false);
    try {
      const next = await api<{ code: string }>('/api/requests/resume-code', {});
      if (version === epoch.current) setResumeCode(next.code);
    } catch (error) {
      if (version === epoch.current) setNotice(error instanceof Error ? error.message : 'Could not create a resume code.');
    } finally {
      setCreatingCode(false);
    }
  }

  async function copyResumeCode() {
    try {
      await navigator.clipboard.writeText(resumeCode);
      setCopied(true);
    } catch {
      setNotice('Select the resume code and copy it manually.');
    }
  }

  function toggleVoice() {
    if (phase !== 'Mic off') {
      voice.current?.stop();
      void refresh();
      return;
    }
    startVoice(microphoneId);
  }

  function startVoice(deviceId: string) {
    setNotice('');
    const version = epoch.current;
    voice.current = new VoiceSession({
      phase: setPhase, level: setLevel,
      microphone: (label, inputs) => setMicrophone({ label, inputs }),
      error: (error) => { if (epoch.current === version) setNotice(error); },
      transcript: (id, text, final) => {
        if (epoch.current !== version) return;
        message(id, 'user', text, !final, true);
        if (final) setSteps([]);
      },
      discardTranscript: (id) => setMessages((previous) => previous.filter((message) => message.turn_id !== id || !message.draft)),
      event: (event) => eventReceived(event, version),
      interrupted: (id) => setMessages((previous) => previous.map((item) =>
        item.turn_id === id && item.role === 'assistant' ? { ...item, interrupted: true } : item)),
      playbackChanged: () => void refresh(version),
    });
    void voice.current.start(deviceId);
  }

  function chooseMicrophone(deviceId: string) {
    setMicrophoneId(deviceId);
    if (phase === 'Mic off') return;
    voice.current?.stop();
    startVoice(deviceId);
  }

  async function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy || !snapshot || switching || resolved) return;
    const version = epoch.current;
    const controller = new AbortController();
    chatRequest.current = controller;
    const id = crypto.randomUUID();
    setBusy(true);
    setSteps([]);
    setNotice('');
    setDraft('');
    message(id, 'user', text, false, true);
    try {
      await chat(id, text, (incoming) => eventReceived(incoming, version), controller.signal);
    } catch (error) {
      if (!controller.signal.aborted && version === epoch.current) {
        setMessages((previous) => previous.filter((item) => item.turn_id !== id || !item.draft));
        setNotice(error instanceof Error ? error.message : 'Chat failed. Try again.');
      }
    } finally {
      if (version === epoch.current) {
        await refresh(version);
        setBusy(false);
      }
    }
  }

  async function setFault(fault: string) {
    try {
      await api('/api/fault', { fault: fault || null });
      await refresh();
    } catch {
      setNotice('Could not set the demo fault. Try again.');
    }
  }

  const traces = snapshot?.traces ?? [];
  const trace = traces.find((item) => item.id === traceId) ?? traces.at(-1);
  const metrics = trace?.metrics;
  const display = (value: unknown, suffix = '') => value == null ? 'Unavailable' : String(value) + suffix;
  const cost = (value: unknown) => typeof value === 'number' ? 'USD ' + value.toFixed(6) : 'Unavailable';

  return (
    <main className="workspace">
      <header className="header">
        <div className="brand"><span aria-hidden="true" className="mark">L</span><h1>Loopp Support</h1></div>
        <div className="account">
          <label htmlFor="account">Demo account</label>
          <select id="account" value={snapshot?.accountId ?? ''} disabled={!snapshot || switching}
            onChange={(event) => void switchRequest('/api/session', { accountId: event.target.value })}>
            {accounts.map((account) => <option key={account.id} value={account.id}>
              {account.name} · {account.tier}{account.contractStatus === 'expired' ? ' expired' : ''}
            </option>)}
          </select>
          <a href="/admin">Staff desk</a>
        </div>
      </header>
      <section className="panel case-panel" aria-label="Support request">
        <div className="case-bar">
          <div className="case-identity">
            <h2>Support request {snapshot && <code title={snapshot.request.id}>{snapshot.request.id.slice(0, 8).toUpperCase()}</code>}</h2>
            {requestStatus && <span className="case-status" data-status={requestStatus}>{requestStatusLabels[requestStatus]}</span>}
          </div>
          <button className="secondary" disabled={!snapshot || switching || busy}
            onClick={() => void switchRequest('/api/session', { accountId: snapshot?.accountId })}>New request</button>
        </div>
        <details className="case-tools">
          <summary>Save or resume a request</summary>
          <div className="case-controls">
            <div>
              <button className="secondary" disabled={!snapshot || switching || creatingCode}
                onClick={() => void createResumeCode()}>{resumeCode ? 'Replace resume code' : 'Create resume code'}</button>
              {resumeCode && <>
                <div className="resume-code">
                  <input aria-label="Resume code to save" value={resumeCode} readOnly onFocus={(event) => event.target.select()} />
                  <button className="secondary" onClick={() => void copyResumeCode()}>{copied ? 'Copied' : 'Copy'}</button>
                </div>
                <p>Keep this code private. It gives access to this request and its conversation.</p>
              </>}
            </div>
            <form onSubmit={(event) => {
              event.preventDefault();
              if (resumeInput.trim()) void switchRequest('/api/requests/resume', { code: resumeInput });
            }}>
              <label htmlFor="request-resume">Resume an existing request</label>
              <div className="resume-code">
                <input id="request-resume" placeholder="Paste resume code" autoComplete="off" spellCheck={false}
                  value={resumeInput} onChange={(event) => setResumeInput(event.target.value)} maxLength={80} />
                <button disabled={!resumeInput.trim() || switching || busy}>Resume</button>
              </div>
            </form>
          </div>
        </details>
      </section>
      <section className="panel" aria-label="Support conversation">
        <div className="voice">
          <div><h2>Live voice</h2><p>AI-generated voice</p></div>
          <div className="audio">
            <div className="waveform" aria-hidden="true">{peaks.map((peak, index) =>
              <i key={index} style={{ height: 4 + 29 * peak * level }} />
            )}</div>
            <span className="phase" role="status">{phase}</span>
          </div>
          <div className="actions">
            {phase === 'Speaking' && <button className="secondary" onClick={() => voice.current?.stopPlayback()}>Stop playback</button>}
            {phase === 'Hearing you' && <button className="secondary" onClick={() => voice.current?.sendUtterance()}>Send audio</button>}
            <button onClick={toggleVoice} disabled={!voiceEnabled || !snapshot || switching || (resolved && phase === 'Mic off')}>
              {phase === 'Mic off' ? 'Start voice' : 'End voice'}
            </button>
          </div>
          {microphone.inputs.length > 1 ? <div className="voice-device">
            <label htmlFor="voice-microphone">Microphone</label>
            <select id="voice-microphone" value={microphoneId} disabled={phase === 'Connecting' || phase === 'Reconnecting'}
              onChange={(event) => chooseMicrophone(event.target.value)}>
              <option value="">System default{!microphoneId && microphone.label ? ' (' + microphone.label + ')' : ''}</option>
              {microphone.inputs.map(({ deviceId, label }, index) =>
                <option key={deviceId} value={deviceId}>{label || 'Microphone ' + (index + 1)}</option>)}
            </select>
          </div> : phase !== 'Mic off' && microphone.label &&
            <p className="voice-device">Microphone · {microphone.label}</p>}
        </div>
        {!voiceEnabled && <p className="notice">Live voice requires a configured server key. Chat is available.</p>}
        {notice && <p className="notice" role="alert">{notice}</p>}
        <div className="conversation" ref={conversation} role="log" aria-label="Conversation transcript">
          <article className="message"><span>Loopp Support</span><p>{welcome}</p></article>
          {messages.map((item) => <article key={item.turn_id + item.role}
            className={'message ' + (item.role === 'user' ? 'user' : item.role === 'staff' ? 'staff-message' : '')}>
            <span>{item.role === 'user' ? 'You' : item.role === 'staff' ? 'Human support' : 'Loopp Support'}
              {item.interrupted ? ' · playback interrupted' : ''}</span>
            <p>{item.text}</p>
          </article>)}
        </div>
        {!!steps.length && <ul className="steps" aria-label="Current tool steps">{steps.map((step) => <li key={step.key}>
          {stepLabel(step.tool, step.agent)} · {step.status}
        </li>)}</ul>}
        {snapshot?.quote && <p className="notice">Pending refund · {snapshot.quote.amount}. Confirm in chat or voice.</p>}
        <form className="composer" onSubmit={(event) => void sendText(event)}>
          <input aria-label="Message" placeholder={resolved ? 'This request is resolved' : 'Type a message'} value={draft}
            onChange={(event) => setDraft(event.target.value)} maxLength={1000} disabled={resolved} />
          <button disabled={!draft.trim() || !snapshot || busy || switching || resolved}>{busy ? 'Sending…' : 'Send'}</button>
        </form>
      </section>
      <details className="trace">
        <summary>Turn details</summary>
        <div className="trace-controls">
          <label>Inject a fault on the next turn
            <select disabled={!snapshot || switching || busy} value={snapshot?.fault ?? ''}
              onChange={(event) => void setFault(event.target.value)}>
              <option value="">None</option><option value="model.timeout">Model timeout</option>
              <option value="model.429">Model HTTP 429</option><option value="retrieval.failed">Policy retrieval failure</option>
              <option value="tool.failed">Order lookup failure</option>
            </select>
          </label>
          {!!traces.length && <label>Turn
            <select value={trace?.id ?? ''} onChange={(event) => setTraceId(event.target.value)}>
              {traces.map((item, index) => <option key={item.id} value={item.id}>Turn {index + 1} · {item.mode}</option>)}
            </select>
          </label>}
        </div>
        {trace && <>
          <dl className="metrics">
            <div><dt>Turn ID</dt><dd>{trace.id}</dd></div>
            <div><dt>Outcome</dt><dd>{trace.outcome}</dd></div>
            <div><dt>Prompt version</dt><dd>{display(metrics?.promptVersion)}</dd></div>
            <div><dt>Decision</dt><dd>{display(metrics?.decision)}</dd></div>
            <div><dt>Input summary</dt><dd>{JSON.stringify(metrics?.input ?? null)}</dd></div>
            <div><dt>First event</dt><dd>{display(metrics?.firstEventMs, ' ms')}</dd></div>
            <div><dt>First answer</dt><dd>{display(metrics?.firstAnswerMs, ' ms')}</dd></div>
            <div><dt>Turn duration</dt><dd>{display(metrics?.elapsedMs, ' ms')}</dd></div>
            <div><dt>First audio</dt><dd>{display(metrics?.firstAudioMs, ' ms')}</dd></div>
            <div><dt>Playback</dt><dd>{display(metrics?.playback)}</dd></div>
            <div><dt>Provider tokens</dt><dd>{display(metrics?.modelTokens)}</dd></div>
            <div><dt>Delivered PCM</dt><dd>{display(metrics?.audioSeconds, ' s')}</dd></div>
            <div><dt>Text estimate</dt><dd>{cost(metrics?.estimatedCost)}</dd></div>
            {trace.mode === 'voice' && <>
              <div><dt>Transcribed audio</dt><dd>{display(metrics?.sttAudioSeconds, ' s')}</dd></div>
              <div><dt>Voice response stream</dt><dd>{display(metrics?.audioStreamMs, ' ms')}</dd></div>
              <div><dt>Transcription estimate</dt><dd>{cost(metrics?.sttEstimatedCost)}</dd></div>
              <div><dt>Speech estimate</dt><dd>{cost(metrics?.ttsEstimatedCost)}</dd></div>
            </>}
          </dl>
          <ol>{trace.tools.map((tool) => <li key={tool.step}>
            {stepLabel(tool.tool, tool.detail?.agent)} · {tool.status} · {display(tool.elapsedMs, ' ms')}
            {traceDecision(tool.tool, tool.detail) && <span> · {traceDecision(tool.tool, tool.detail)}</span>}
            {tool.detail && <details><summary>{tool.detail.prompt ? 'Prompt trace and tool result' : 'Tool result'}</summary>
              <pre>{JSON.stringify(tool.detail, null, 2)}</pre></details>}
          </li>)}</ol>
        </>}
      </details>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(/^\/admin\/?$/.test(window.location.pathname) ? <Admin /> : <App />);
