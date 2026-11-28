export type TurnEvent = {
  type: 'tool.started' | 'tool.completed' | 'tool.failed' | 'answer.delta' | 'turn.completed' | 'turn.error' | 'playback.updated';
  turnId: string;
  sequence?: number;
  tool?: string;
  agent?: string;
  step?: number;
  text?: string;
  message?: string;
};

export type Account = { id: string; name: string; tier: string; contractStatus: string };
export type Message = { turn_id: string; role: 'user' | 'assistant'; text: string; draft?: boolean; interrupted?: boolean };
export type Trace = {
  id: string;
  mode: 'chat' | 'voice';
  outcome: string;
  metrics: Record<string, unknown> | null;
  tools: { step: number; tool: string; status: string; elapsedMs: number | null; detail: Record<string, unknown> | null }[];
};
export type Snapshot = {
  accountId: string; messages: Message[]; quote: { amount: string; expiresAt: number } | null;
  refunds: { reference: string }[]; tickets: { reference: string; reason: string }[];
  traces: Trace[]; fault: string | null;
};

export async function api<T>(path: string, data?: object): Promise<T> {
  const response = await fetch(path, data && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(details.error || 'Support is temporarily unavailable.');
  }
  return response.json();
}

export async function chat(turnId: string, text: string, onEvent: (event: TurnEvent) => void, signal: AbortSignal) {
  const response = await fetch('/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turnId, text }), signal,
  });
  if (!response.ok) {
    const details = await response.json().catch(() => ({}));
    throw new Error(details.error || 'The chat request failed.');
  }
  if (!response.body) throw new Error('The conversation stream could not start.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  let complete = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += value;
      let split = pending.indexOf('\n\n');
      while (split >= 0) {
        const block = pending.slice(0, split);
        pending = pending.slice(split + 2);
        const payload = block.split('\n').find((line) => line.startsWith('data: '));
        if (payload) {
          const event: TurnEvent = JSON.parse(payload.slice(6));
          if (event.type === 'turn.completed') complete = true;
          onEvent(event);
        }
        split = pending.indexOf('\n\n');
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!complete) throw new Error('Chat disconnected. Your conversation has been reloaded. You can try again.');
}
