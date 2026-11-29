import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, api, requestStatusLabels, type RequestStatus } from './client';

type StaffSession = { enabled: boolean; authenticated: boolean };
type QueueItem = {
  id: string;
  status: RequestStatus;
  updated_at: string;
  customer_name: string;
  ticket: string | null;
};
type RequestDetail = Omit<QueueItem, 'ticket'> & {
  order_id: string | null;
  product_name: string | null;
  messages: { position: string | number; role: 'user' | 'assistant' | 'staff'; text: string }[];
  history: { position: string | number; status: RequestStatus; actor: string; created_at: string }[];
  tickets: { reference: string; reason: string }[];
};

const statuses = Object.keys(requestStatusLabels) as RequestStatus[];
const roleLabel = { user: 'Customer', assistant: 'Loopp Support', staff: 'Human support' };
const timeLabel = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function Admin() {
  const [session, setSession] = useState<StaffSession | null>(null);
  const [key, setKey] = useState('');
  const [filter, setFilter] = useState<RequestStatus | 'all'>('all');
  const [queue, setQueue] = useState<QueueItem[] | null>(null);
  const [selected, setSelected] = useState('');
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [status, setStatus] = useState<RequestStatus>('IN_REVIEW');
  const [reply, setReply] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const replyAttempt = useRef<{ text: string; status: RequestStatus; id: string } | null>(null);
  const authenticated = session?.authenticated === true;

  function handleError(reason: unknown) {
    if (reason instanceof ApiError && reason.status === 401) {
      setSession({ enabled: true, authenticated: false });
      setQueue(null);
      setDetail(null);
      setSelected('');
      setReply('');
      replyAttempt.current = null;
    }
    setError(reason instanceof Error ? reason.message : 'Could not load the support desk.');
  }

  useEffect(() => {
    void api<StaffSession>('/api/admin/session').then(setSession).catch(handleError);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    let active = true;
    void api<QueueItem[]>('/api/admin/requests?status=' + filter).then((next) => {
      if (active) setQueue(next);
    }).catch((reason) => { if (active) handleError(reason); });
    return () => { active = false; };
  }, [authenticated, filter, revision]);

  useEffect(() => {
    if (!authenticated || !selected) return;
    let active = true;
    void api<RequestDetail>('/api/admin/requests/' + selected).then((next) => {
      if (!active) return;
      setDetail(next);
    }).catch((reason) => { if (active) handleError(reason); });
    return () => { active = false; };
  }, [authenticated, selected, revision]);

  useEffect(() => {
    if (detail) setStatus(detail.status);
  }, [detail?.id, detail?.status]);

  async function signIn(event: FormEvent) {
    event.preventDefault();
    if (!key || busy) return;
    setBusy(true);
    setError('');
    try {
      setSession(await api<StaffSession>('/api/admin/session', { key }));
      setKey('');
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    setBusy(true);
    setError('');
    try {
      await api('/api/admin/logout', {});
      setSession({ enabled: true, authenticated: false });
      setQueue(null);
      setSelected('');
      setDetail(null);
      setReply('');
      setNotice('');
      replyAttempt.current = null;
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  function openRequest(requestId: string) {
    if (requestId === selected || busy) return;
    setSelected(requestId);
    setDetail(null);
    setReply('');
    setNotice('');
    setError('');
    replyAttempt.current = null;
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!detail || busy || (!reply.trim() && status === detail.status)) return;
    setBusy(true);
    setError('');
    setNotice('');
    const text = reply.trim();
    if (text && (replyAttempt.current?.text !== text || replyAttempt.current.status !== status)) {
      replyAttempt.current = { text, status, id: crypto.randomUUID() };
    }
    try {
      const saved = await api<RequestDetail>('/api/admin/requests/' + detail.id,
        { status, reply: text, actionId: replyAttempt.current?.id });
      setDetail(saved);
      setReply('');
      replyAttempt.current = null;
      setNotice(text ? 'Reply sent to the customer.' : 'Request status updated.');
      setRevision((value) => value + 1);
    } catch (reason) {
      handleError(reason);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className={'workspace ' + (authenticated ? 'staff-workspace' : 'staff-login')}>
      <header className="header">
        <div className="brand"><span aria-hidden="true" className="mark">L</span><h1>Loopp Support Desk</h1></div>
        <div className="actions">
          <a href="/">Customer workspace</a>
          {authenticated && <button className="secondary" disabled={busy} onClick={() => void signOut()}>Sign out</button>}
        </div>
      </header>
      {error && <p className="notice staff-notice" role="alert">{error}</p>}
      {!authenticated ? (
        <section className="panel staff-login-panel" aria-label="Staff sign-in">
          <h2>Staff sign-in</h2>
          {session === null ? <p>Checking staff access…</p> : session.enabled ? (
            <form onSubmit={(event) => void signIn(event)}>
              <label>Staff access key
                <input type="password" value={key} maxLength={512} autoComplete="current-password"
                  onChange={(event) => setKey(event.target.value)} />
              </label>
              <button disabled={!key || busy}>Sign in</button>
            </form>
          ) : <p>The staff workspace is disabled until a server access key is configured.</p>}
        </section>
      ) : (
        <div className="desk">
          <aside className="panel request-queue" aria-label="Support request queue">
            <div className="desk-heading">
              <h2>Requests</h2>
              <button className="secondary" onClick={() => { setError(''); setRevision((value) => value + 1); }}
                disabled={busy}>Refresh</button>
            </div>
            <label className="queue-filter">Status
              <select value={filter} onChange={(event) => { setQueue(null); setFilter(event.target.value as typeof filter); }}>
                <option value="all">All statuses</option>
                {statuses.map((value) => <option key={value} value={value}>{requestStatusLabels[value]}</option>)}
              </select>
            </label>
            {queue === null ? <p className="desk-empty">Loading requests…</p> : queue.length === 0 ? (
              <p className="desk-empty">No requests in this view.</p>
            ) : (
              <ul className="queue-list">
                {queue.map((item) => <li key={item.id}>
                  <button className="queue-item" type="button" aria-pressed={item.id === selected}
                    disabled={busy} onClick={() => openRequest(item.id)}>
                    <strong>{item.customer_name}</strong>
                    <span className="case-status" data-status={item.status}>{requestStatusLabels[item.status]}</span>
                    <span className="queue-reference">{item.ticket ?? item.id.slice(0, 8).toUpperCase()}</span>
                    <small>{timeLabel(item.updated_at)}</small>
                  </button>
                </li>)}
              </ul>
            )}
          </aside>
          <section className="panel staff-detail" aria-label="Request details">
            {!detail ? <p className="desk-empty">{selected ? 'Loading request…' : 'Select a request to view the conversation.'}</p> : (
              <>
                <div className="case-heading">
                  <div><h2>{detail.customer_name}</h2><p className="case-id">Request {detail.id}</p>
                    {detail.order_id && <p>{detail.order_id} · {detail.product_name}</p>}
                  </div>
                  <span className="case-status" data-status={detail.status}>{requestStatusLabels[detail.status]}</span>
                </div>
                {!!detail.tickets.length && <ul className="case-tickets" aria-label="Escalation tickets">
                  {detail.tickets.map((ticket) => <li key={ticket.reference}><strong>{ticket.reference}</strong> · {ticket.reason.replaceAll('-', ' ')}</li>)}
                </ul>}
                <div className="conversation staff-transcript" role="log" aria-label="Request transcript">
                  {detail.messages.map((message) => (
                    <article className={'message ' + (message.role === 'user' ? 'user' : message.role === 'staff' ? 'staff-message' : '')}
                      key={message.position}>
                      <span>{roleLabel[message.role]}</span><p>{message.text}</p>
                    </article>
                  ))}
                </div>
                <form className="staff-reply" onSubmit={(event) => void save(event)}>
                  <label>Reply to customer
                    <textarea value={reply} onChange={(event) => setReply(event.target.value)} rows={3} maxLength={2000}
                      placeholder="Write a reply or request more information" />
                  </label>
                  <div className="staff-submit">
                    <label>Request status
                      <select value={status} onChange={(event) => setStatus(event.target.value as RequestStatus)}>
                        {statuses.map((value) => <option key={value} value={value}>{requestStatusLabels[value]}</option>)}
                      </select>
                    </label>
                    <button disabled={busy || (!reply.trim() && status === detail.status)}>{reply.trim() ? 'Send reply' : 'Save status'}</button>
                  </div>
                  {notice && <p className="staff-confirmation" role="status">{notice}</p>}
                </form>
                <details className="case-history">
                  <summary>Status history</summary>
                  <ol>{detail.history.map((entry) => (
                    <li key={entry.position}><strong>{requestStatusLabels[entry.status]}</strong> · {entry.actor} · {timeLabel(entry.created_at)}</li>
                  ))}</ol>
                </details>
              </>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
