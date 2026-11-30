import { useEffect, useRef, useState } from 'react';
import { type Trace } from './client';
import { agentNames, toolNames, traceDecision } from './trace-labels';
type Step = Trace['tools'][number];
type NodeState = 'idle' | 'running' | 'replay' | 'completed' | 'failed' | 'interrupted' | 'routed';
const roles = {
  supervisor: 'Account & session', reasoning: 'Intent & context', router: 'Dispatch',
  refund: 'Orders & refunds', faq: 'Policy questions', orders: 'Reserved endpoint',
  support: 'Clarification & handoff', policy: 'Assess clauses', review: 'Check the proposal',
};
type AgentId = keyof typeof roles;

const outcomes: Record<string, string> = {
  running: 'Running', completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted',
};
const nodeLabels: Record<NodeState, string> = {
  idle: 'Idle', running: 'Running', replay: 'Replay step', completed: 'Completed',
  failed: 'Failed', interrupted: 'Interrupted', routed: 'Routed here',
};
const decisions: Record<string, string> = {
  'order-selection-required': 'Awaiting order selection', 'refund-reason-required': 'Awaiting refund reason',
  quoted: 'Awaiting refund confirmation', 'refund-committed': 'Simulated refund issued',
  'existing-refund': 'Existing refund found', declined: 'Refund declined',
  'damage-after-delivery': 'After-delivery damage is ineligible', 'damage-origin-required': 'Waiting for damage details',
  'staff-follow-up': 'Sent to human support', incomplete: 'Applicable policy missing',
  conflict: 'Conflicting policies', 'low-confidence-policy': 'Insufficient policy evidence',
  'return-needs-review': 'Return needs review', 'customer-requested': 'Customer requested human support',
};
const humanize = (value: string) => value.replaceAll('-', ' ').replace(/^./, (char) => char.toUpperCase());
const metric = (trace: Trace | undefined, field: string, suffix = '') => {
  const number = trace?.metrics?.[field];
  return typeof number === 'number' ? String(number) + suffix : '—';
};

function evidence(step: Step) {
  const detail = step.detail;
  if (!detail) return [];
  if (step.status === 'failed') return typeof detail.message === 'string' ? [detail.message] : [];
  if (step.tool === 'getOrder' && typeof detail.orderNumber === 'string') {
    return [typeof detail.productName === 'string' ? detail.orderNumber + ' · ' + detail.productName : detail.orderNumber];
  }
  if (step.tool === 'getOrder' && detail.needsSelection) return ['Customer must select an order'];
  if (step.tool === 'selectNextStep' && typeof detail.intent === 'string') {
    return [humanize(detail.intent), ...(typeof detail.model === 'string' ? [detail.model] : [])];
  }
  if (step.tool === 'createEscalationTicket' && typeof detail.reference === 'string') return [detail.reference];
  if (step.tool === 'searchPolicies') {
    const scoped = Array.isArray(detail.evidence) ? detail.evidence : [];
    const matches = scoped.length ? scoped
      : detail.decision === 'matched' && Array.isArray(detail.candidates) ? detail.candidates.slice(0, 1) : [];
    const citations = matches.filter((value): value is { title: string; version: string } =>
      !!value && typeof value.title === 'string' && typeof value.version === 'string');
    return [...new Set(citations.map(({ title, version }) => (scoped.length ? '' : 'Top retrieval result · ') + title + ' · ' + version))];
  }
  return [];
}

function Architecture({ steps, focus, replay }: { steps: Step[]; focus?: Step; replay: boolean }) {
  const latest = new Map<unknown, Step>();
  let target: unknown;
  for (const step of steps) {
    latest.set(step.detail?.agent, step);
    if (step.tool === 'routeRequest' && step.status === 'completed') target = step.detail?.target;
  }
  const recheck = steps.some((step) => (step.tool === 'searchPolicies' && step.detail?.feedback) ||
    (step.tool === 'reviewDamageProposal' && step.detail?.decision === 'recheck'));

  function node(id: AgentId) {
    const last = latest.get(id);
    let state: NodeState = target === id ? 'routed' : 'idle';
    if (last?.status === 'completed' || last?.status === 'failed' || last?.status === 'running' || last?.status === 'interrupted') {
      state = last.status;
    }
    if (replay && last && last.step === focus?.step) state = 'replay';

    return (
      <li key={id} className="agent-node" data-state={state} data-agent={id} aria-current={state === 'running' || state === 'replay' ? 'step' : undefined}>
        <strong>{agentNames[id]}</strong>
        <span>{roles[id]}</span>
        {state !== 'idle' && <small>{nodeLabels[state]}</small>}
      </li>
    );
  }

  return (
    <section className="panel observer-architecture" aria-labelledby="observer-arch-title">
      <div className="observer-heading">
        <h2 id="observer-arch-title">Agent architecture</h2>
        <span className="observer-caption">Shared by voice and chat</span>
      </div>
      <ol className="agent-row agent-core" aria-label="Request orchestration">
        {(['supervisor', 'reasoning', 'router'] as const).map(node)}
      </ol>
      <div className="route-connector" aria-hidden="true"><span /></div>
      <ul className="agent-row agent-domains" aria-label="Support domains">
        {(['refund', 'faq', 'orders', 'support'] as const).map(node)}
      </ul>
      <div className="agent-workers">
        <div className="observer-heading">
          <h3>Inside the Refund Agent</h3>
          {recheck && <span className="observer-recheck">Policy recheck requested</span>}
        </div>
        <ol className="agent-row agent-core" aria-label="Refund specialists">
          {(['policy', 'review'] as const).map(node)}
        </ol>
      </div>
    </section>
  );
}

export function DemoObserver({ traces, liveTrace }: { traces: Trace[]; liveTrace: Trace | null }) {
  const [selected, setSelected] = useState('');
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const timeline = useRef<HTMLOListElement>(null);
  const saved = traces.find((trace) => trace.id === liveTrace?.id);
  const pending = liveTrace && (!saved || saved.outcome === 'running');
  const live = pending ? liveTrace : traces.at(-1);
  const historical = traces.find((trace) => trace.id === selected && trace.outcome !== 'running');
  const active = historical ?? live ?? undefined;
  const tools = active?.tools ?? [];
  const visible = historical && cursor !== null ? tools.slice(0, cursor) : tools;
  const focus = historical && cursor !== null ? visible.at(-1) : undefined;
  const maxDuration = Math.max(1, ...visible.map((step) => step.elapsedMs ?? 0));
  const logicDecision = active?.metrics?.decision;
  const cost = active?.metrics?.estimatedCost;
  const reachedEnd = !historical || cursor === null || cursor === tools.length;
  const showOutcome = reachedEnd && active?.outcome !== 'running';
  const savedTurns = traces.filter((trace) => trace.outcome !== 'running');
  const mode = active?.mode === 'voice' ? 'Voice' : active?.mode === 'chat' ? 'Chat' : '';
  const turnState = !active ? 'Ready' : historical && !reachedEnd ? 'Replay' : outcomes[active.outcome] ?? humanize(active.outcome);

  useEffect(() => {
    if (!playing || !historical || cursor === null || cursor >= tools.length) return;
    const next = cursor + 1;
    const timer = window.setTimeout(() => {
      setCursor(next);
      if (next === tools.length) setPlaying(false);
    }, 750);
    return () => window.clearTimeout(timer);
  }, [playing, historical?.id, cursor, tools.length]);

  useEffect(() => {
    const list = timeline.current;
    if (list && (!historical || cursor !== null)) list.scrollTop = list.scrollHeight;
  }, [historical?.id, cursor, visible.length]);

  function changeTurn(id: string) {
    setPlaying(false);
    setCursor(null);
    setSelected(id);
    if (id && timeline.current) timeline.current.scrollTop = 0;
  }

  function toggleReplay() {
    if (playing) {
      setPlaying(false);
    } else {
      setCursor(cursor !== null && cursor > 0 && cursor < tools.length ? cursor : 1);
      setPlaying(true);
    }
  }

  return (
    <aside className="demo-observer" aria-label="Demo observer">
      <div className="observer-toolbar">
        <div><h2>Execution observer</h2><p role="status">{mode ? mode + ' · ' : ''}{turnState}</p></div>
        <div className="observer-view">
          <label htmlFor="observe-turn">View</label>
          <select id="observe-turn" value={historical?.id ?? ''} onChange={(event) => changeTurn(event.target.value)}>
            <option value="">Follow live</option>
            {savedTurns.map((trace) => (
              <option value={trace.id} key={trace.id}>Turn {traces.indexOf(trace) + 1} · {trace.mode}</option>
            ))}
          </select>
        </div>
      </div>
      <Architecture steps={visible} focus={focus} replay={Boolean(historical)} />
      <section className="panel observer-timeline" aria-labelledby="observer-timeline-title">
        <div className="observer-heading">
          <h2 id="observer-timeline-title">Execution timeline</h2>
          <span className="observer-caption">{visible.length} {visible.length === 1 ? 'step' : 'steps'}</span>
        </div>
        {historical && !!tools.length && (
          <div className="observer-replay">
            <button type="button" className="secondary" onClick={toggleReplay}>{playing ? 'Pause replay' : 'Play replay'}</button>
            <label>Step {cursor ?? tools.length} of {tools.length}
              <input type="range" aria-label="Replay step" min={0} max={tools.length} value={cursor ?? tools.length}
                onChange={(event) => { setPlaying(false); setCursor(Number(event.target.value)); }} />
            </label>
          </div>
        )}
        {visible.length ? (
          <ol className="observer-steps" ref={timeline}>
            {visible.map((step) => {
              const highlight = step.step === focus?.step || step.status === 'running';
              const note = traceDecision(step.tool, step.detail);
              const context = evidence(step);
              const performer = typeof step.detail?.agent === 'string' ? agentNames[step.detail.agent] ?? step.detail.agent : '';
              return (
                <li key={active?.id + ':' + step.step} data-status={step.status} data-focus={highlight || undefined}>
                  <span className="observer-step-number" aria-label={'Step ' + step.step}>{step.step}</span>
                  <div>
                    <strong>{toolNames[step.tool] ?? step.tool}</strong>
                    {performer && <span className="observer-step-agent">{performer}</span>}
                    {note && <p>{note}</p>}
                    {context.map((line) => <p className="observer-caption" key={line}>{line}</p>)}
                  </div>
                  <div className="observer-step-time">
                    <span>{step.status === 'completed' ? 'Done' : humanize(step.status)}</span>
                    {step.elapsedMs !== null && <span>{step.elapsedMs} ms</span>}
                  </div>
                  {step.elapsedMs !== null && <span className="observer-duration" aria-hidden="true"
                    style={{ width: ((step.elapsedMs / maxDuration) * 100) + '%' }} />}
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="observer-empty">{historical ? 'No steps at this point in the replay.'
            : active?.outcome === 'running' ? 'Waiting for the first Agent step…'
              : active ? 'This turn had no Agent tool steps.' : 'Send a message or start voice to see the Agents in action.'}</p>
        )}
        {(showOutcome && active?.metrics) && (
          <>
            {typeof logicDecision === 'string' && <p className="observer-decision"><strong>Decision</strong> {decisions[logicDecision] ?? humanize(logicDecision)}</p>}
            <dl className="observer-metrics">
              <div><dt>First answer</dt><dd>{metric(active, 'firstAnswerMs', ' ms')}</dd></div>
              <div><dt>Turn duration</dt><dd>{metric(active, 'elapsedMs', ' ms')}</dd></div>
              <div><dt>Provider tokens</dt><dd>{metric(active, 'modelTokens')}</dd></div>
              <div><dt>Text cost est.</dt><dd>{typeof cost === 'number' ? 'USD ' + cost.toFixed(6) : '—'}</dd></div>
            </dl>
          </>
        )}
      </section>
    </aside>
  );
}
