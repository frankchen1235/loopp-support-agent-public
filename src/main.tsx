import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { VoiceSession, type VoicePhase } from './voice';
import './styles.css';

type Account = { id: string; name: string; tier: string; contractStatus: string };
type Message = { id: string; role: 'You' | 'Loopp Support'; text: string; draft?: boolean; interrupted?: boolean };
const welcome: Message = {
  id: 'welcome',
  role: 'Loopp Support',
  text: 'Start voice and say a short sentence. Your transcript and the spoken playback will appear here.',
};
const peaks = [0.25, 0.4, 0.65, 0.42, 0.8, 0.59, 0.95, 0.7, 1, 0.55, 0.78, 0.39, 0.6, 0.3, 0.2];

function App() {
  const voice = useRef<VoiceSession>(null);
  const conversation = useRef<HTMLDivElement>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState('');
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('Mic off');
  const [level, setLevel] = useState(0);
  const [messages, setMessages] = useState<Message[]>([welcome]);
  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    async function initialize() {
      const options = { signal: controller.signal };
      try {
        const [health, fixtures] = await Promise.all([fetch('/api/health', options), fetch('/api/accounts', options)]);
        if (!health.ok || !fixtures.ok) throw new Error('Backend unavailable');
        const healthInfo = await health.json();
        const items: Account[] = await fixtures.json();
        setVoiceEnabled(healthInfo.voiceEnabled);
        setAccounts(items);
        setAccountId(items[0]?.id ?? '');
      } catch {
        if (!controller.signal.aborted) setNotice('Could not load the support workspace.');
      }
    }
    void initialize();
    return () => {
      controller.abort();
      voice.current?.stop();
    };
  }, []);

  useEffect(() => {
    const list = conversation.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages]);

  function toggleVoice() {
    if (phase !== 'Mic off') {
      voice.current?.stop();
      return;
    }
    setNotice('');
    voice.current = new VoiceSession({
      phase: setPhase,
      level: setLevel,
      error: setNotice,
      transcript: (id, text, final) => setMessages((previous) => {
        if (!previous.some((message) => message.id === id)) {
          return [...previous, { id, role: 'You', text, draft: !final }];
        }
        return previous.map((message) => message.id === id
          ? { ...message, text: final ? text : message.text + text, draft: !final }
          : message);
      }),
      answer: (id, text) => setMessages((previous) => [...previous, { id: 'reply-' + id, role: 'Loopp Support', text }]),
      interrupted: (id) => setMessages((previous) => previous.map((message) => message.id === 'reply-' + id
        ? { ...message, interrupted: true }
        : message)),
    });
    void voice.current.start();
  }

  function sendText(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    const id = crypto.randomUUID();
    setMessages((previous) => [
      ...previous,
      { id, role: 'You', text },
      { id: 'reply-' + id, role: 'Loopp Support', text: 'Message received. This preview is focused on testing live voice.' },
    ]);
    setDraft('');
  }

  return (
    <main className="workspace">
      <header className="header">
        <div className="brand"><span aria-hidden="true" className="mark">L</span><h1>Loopp Support</h1></div>
        <div className="account">
          <label htmlFor="account">Demo account</label>
          <select id="account" value={accountId} disabled={!accounts.length} onChange={(event) => setAccountId(event.target.value)}>
            {accounts.map((account) => <option key={account.id} value={account.id}>{account.name} · {account.tier}</option>)}
          </select>
        </div>
      </header>
      <section className="panel" aria-label="Support conversation">
        <div className="voice">
          <div>
            <h2>Live voice</h2>
            <p>AI-generated voice</p>
          </div>
          <div className="audio">
            <div className="waveform" aria-hidden="true">{peaks.map((peak, index) =>
              <i key={index} style={{ height: 4 + 29 * peak * level }} />
            )}</div>
            <span className="phase" role="status">{phase}</span>
          </div>
          <div className="actions">
            {phase === 'Speaking' && <button className="secondary" onClick={() => voice.current?.stopPlayback()}>Stop playback</button>}
            <button onClick={toggleVoice} disabled={!voiceEnabled}>{phase === 'Mic off' ? 'Start voice' : 'End voice'}</button>
          </div>
        </div>
        {!voiceEnabled && <p className="notice">Live voice becomes available when the server has an OpenAI API key.</p>}
        {notice && <p className="notice" role="alert">{notice}</p>}
        <div className="conversation" ref={conversation} role="log" aria-label="Conversation transcript">
          {messages.map((message) => <article key={message.id} className={'message ' + (message.role === 'You' ? 'user' : '')}>
            <span>{message.role}{message.draft ? ' · transcribing' : ''}{message.interrupted ? ' · playback interrupted' : ''}</span>
            <p>{message.text}</p>
          </article>)}
        </div>
        <form className="composer" onSubmit={sendText}>
          <input aria-label="Message" placeholder="Type a message" value={draft} onChange={(event) => setDraft(event.target.value)} maxLength={1000} />
          <button disabled={!draft.trim()}>Send</button>
        </form>
      </section>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
