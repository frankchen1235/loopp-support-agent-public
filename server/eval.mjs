import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { addDays, connect, migrate } from './data.mjs';
import { damageEligibility, embeddingProvider, ingest, readPolicies, searchPolicies } from './policies.mjs';

const base = '2026-11-25';
const cases = JSON.parse(await readFile(new URL('../fixtures/rag-eval.json', import.meta.url), 'utf8'));
export async function evaluate(db, embedding, split, thresholds = [embedding.threshold]) {
  const corpus = await readPolicies();
  const details = [];
  for (const variant of ['normal', 'conflict', 'missing', 'foreign']) {
    const selected = cases.filter((row) => row.split === split && (row.variant ?? 'normal') === variant);
    if (variant === 'conflict') {
      const original = corpus.find(({ id }) => id === 'plus-returns');
      await ingest(db, embedding, [...corpus, { ...original, version: '2027-01-01', rules: { windowDays: 15 } }]);
    } else if (variant === 'missing') {
      await ingest(db, embedding, corpus.filter(({ id }) => id !== 'direct-damage'));
    } else {
      await ingest(db, embedding, corpus);
    }
    for (const row of selected) {
      const { scenario, question, expected } = row;
      const tier = ['standard', 'expired'].includes(scenario) ? 'Standard' : 'Plus';
      const sellerType = scenario === 'marketplace' ? 'marketplace' : 'direct';
      const input = { query: question, tier, sellerType, sellerId: sellerType === 'direct' ? 'loopp' : 'sound-market', purpose: 'damage' };
      const order = { delivered_on: addDays(base, -(row.days ?? (scenario === 'standard' ? 18 : 1))),
        paid_cents: scenario === 'high' ? 7900 : 2900, currency: variant === 'foreign' ? 'EUR' : 'USD' };
      for (const threshold of thresholds) {
        const result = await searchPolicies(db, { ...embedding, threshold }, input);
        const decision = expected === 'irrelevant' && result.decision === 'irrelevant' ? 'irrelevant' :
          damageEligibility(result, order, base).decision;
        details.push({ id: row.id, threshold, expected, actual: decision,
          expectedClause: row.policy, clauseHit: row.policy ? result.evidence.some((item) => item.id === row.policy) : null,
          retrieval: result.decision, scores: result.evidence.map(({ id, score }) => ({ id, score })) });
      }
    }
  }
  return thresholds.map((threshold) => {
    const rows = details.filter((row) => row.threshold === threshold);
    const clauseRows = rows.filter((row) => row.expectedClause);
    const escalationRows = rows.filter((row) => row.expected === 'review');
    const missed = rows.filter((row) => row.expected !== row.actual || row.clauseHit === false);
    return { split, threshold, cases: rows.length, correctDecisions: rows.filter((row) => row.actual === row.expected).length,
      clauseHits: clauseRows.filter((row) => row.clauseHit).length + '/' + clauseRows.length,
      appropriateEscalations: escalationRows.filter((row) => row.actual === 'review').length + '/' + escalationRows.length,
      incorrectAutoApprovals: rows.filter((row) => row.expected !== 'quote' && row.actual === 'quote').length, missed };
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const provider = embeddingProvider();
  const db = await connect({ url: '', directory: 'memory://' });
  try {
    await migrate(db);
    const split = process.argv[2] ?? 'holdout';
    if (!['tuning', 'holdout'].includes(split)) throw new Error('Choose tuning or holdout');
    const thresholds = split === 'tuning' && provider.id.startsWith('local') ? [0.35, 0.41, 0.48, 0.55] : [provider.threshold];
    const reports = await evaluate(db, provider, split, thresholds);
    console.log(JSON.stringify(reports, null, 2));
    if (split === 'holdout' && reports[0].missed.length) process.exitCode = 1;
  } finally {
    await db.close();
  }
}
