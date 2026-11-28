import { citationText, concepts, searchPolicies } from './policies.mjs';
import { findOrders } from './orders.mjs';

export async function answerPolicyQuestion({ db, embedding, session, account, orderNumber, text, signal, runtime, escalate, setDecision }) {
  const retry = (name, operation, summarize) => runtime.retry(name, operation, summarize, 'faq');
  const { matches: orders } = await retry('getOrder',
    () => findOrders(db, { accountId: account.id, session, intent: 'policy', orderNumber, text }),
    ({ matches }) => ({ matches: matches.length === 1 ? 'one' : matches.length ? 'multiple' : 'none' }));
  const order = orders.length === 1 ? orders[0] : null;
  if (!orders.length && orderNumber) return 'I couldn’t verify that order for this demo account. Check the order number or select the correct account.';
  const topic = order?.seller_type === 'marketplace' ? 'marketplace' :
    concepts.damage.test(text) || concepts.deadline.test(text) || /\breturns?\b/i.test(text) ? 'damage-window' : null;
  let query = text;
  if (topic === 'marketplace') query += ' marketplace seller terms and returns';
  if (topic === 'damage-window' && !concepts.damage.test(text)) query += ' damaged delivery reporting window days';
  const result = await retry('searchPolicies', () => searchPolicies(db, embedding, {
    query, tier: account.effectiveTier, sellerType: order?.seller_type ?? 'direct', sellerId: order?.seller_id ?? 'loopp',
    purpose: 'information',
  }, signal), ({ decision, candidates, evidence }) => ({ decision, candidates, evidence }));
  setDecision(result.decision);
  const matches = result.candidates.filter((policy) => policy.score >= embedding.threshold && (!topic || policy.topic === topic));
  if (!matches.length) return 'I couldn’t find an applicable policy. Tell me what happened and include the item or order number.';
  const versions = new Set(matches.map((policy) => policy.id + '/' + policy.version));
  if (topic && versions.size > 1) return escalate('conflict', null, matches);
  const policy = matches[0];
  return policy.text.replace(/^.*?\n\n/s, '').replace(/\*\*/g, '') + '\n\nPolicy: ' + citationText([policy]) + '.';
}
