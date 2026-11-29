const stepLimit = 14;
export const faults = ['model.timeout', 'model.429', 'retrieval.failed', 'tool.failed'];

export function createTurnRuntime({ db, sessionId, turnId, signal, emit, elapsed }) {
  let step = 0;
  let fault;
  let failedStep;

  async function run(name, operation, summarize = () => null, agent = 'supervisor') {
    signal.throwIfAborted();
    if (++step > stepLimit) throw new Error('Tool step limit exceeded');
    const current = step;
    const start = elapsed();
    const metadata = { tool: name, step: current, agent };
    await db.query('INSERT INTO tool_runs VALUES ($1,$2,$3,$4,$5,$6,NULL)',
      [sessionId, turnId, current, name, 'running', JSON.stringify({ agent })]);
    emit('tool.started', metadata);
    let result;
    try {
      signal.throwIfAborted();
      const matchesFault = (name === 'getOrder' && fault === 'tool.failed') ||
        (name === 'searchPolicies' && fault === 'retrieval.failed') || (name === 'selectNextStep' && fault?.startsWith('model.'));
      if (matchesFault) {
        const injected = fault;
        fault = null;
        throw new Error('Demo fault: ' + injected);
      }
      result = await operation();
      const detail = { ...summarize(result), agent };
      const elapsedMs = elapsed() - start;
      await db.query('UPDATE tool_runs SET status=$4,detail=$5,elapsed_ms=$6 WHERE session_id=$1 AND turn_id=$2 AND step=$3',
        [sessionId, turnId, current, 'completed', JSON.stringify(detail), elapsedMs]);
      emit('tool.completed', { ...metadata, detail, elapsedMs });
    } catch (error) {
      failedStep = name;
      const message = error.message?.startsWith('Demo fault:') ? error.message : signal.aborted ? 'Turn interrupted or timed out.' :
        error.name === 'TimeoutError' || error.name === 'AbortError' ? 'Operation timed out.' :
        /^(Text|Embedding) provider HTTP (429|5\d\d)$/.test(error.message) ? error.message : 'Operation unavailable.';
      const elapsedMs = elapsed() - start;
      const detail = { message, agent };
      await db.query('UPDATE tool_runs SET status=$4,detail=$5,elapsed_ms=$6 WHERE session_id=$1 AND turn_id=$2 AND step=$3',
        [sessionId, turnId, current, 'failed', JSON.stringify(detail), elapsedMs]);
      emit('tool.failed', { ...metadata, message, detail, elapsedMs });
      throw error;
    }
    return result;
  }

  async function retry(name, operation, summarize, agent) {
    try {
      return await run(name, operation, summarize, agent);
    } catch (error) {
      if (signal.aborted) throw error;
      return run(name, operation, summarize, agent);
    }
  }

  return { run, retry, injectFault: (value) => { fault = value; }, get failedStep() { return failedStep; } };
}
