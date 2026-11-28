import { randomUUID } from 'node:crypto';
import { one } from './data.mjs';
import { isConfirmation, isDamageClaim } from './model.mjs';
import { citationText, searchPolicies, damageEligibility } from './policies.mjs';
import { findOrders, orderChoices } from './orders.mjs';

const quoteMinutes = 10;
export const amount = (cents, currency) => currency + ' ' + Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');

export function createRefundAgent({ db, embedding, reviewDamage, issueMockRefund, date, now }) {
  return async function refund({ session, account, text, intent, orderNumbers, signal, runtime, recordUsage, escalate, setDecision }) {
    const id = session.id;
    const tool = (name, operation, summarize) => runtime.run(name, operation, summarize, 'refund');
    const retry = (name, operation, summarize, role = 'refund') => runtime.retry(name, operation, summarize, role);
    if (intent === 'cancel') {
      await db.query('UPDATE sessions SET pending_quote=NULL,claim_text=NULL WHERE id=$1', [id]);
      return 'I cleared the pending refund quote. If you already confirmed a refund, you can still look up its reference.';
    }
    const pending = session.pending_quote;
    const [orderNumber] = orderNumbers;
    const claim = isDamageClaim(text) ? text : orderNumber ? session.claim_text : null;
    if (intent === 'damage' && !claim) return 'Did the item arrive damaged? Tell me what happened and which order it was.';
    if (intent === 'confirm' && (!isConfirmation(text) || !pending && !session.active_line)) {
      return 'I don’t have a refund quote to confirm. Tell me which item arrived damaged.';
    }
    if (orderNumbers.length > 1) {
      if (intent === 'damage') {
        await db.query('UPDATE sessions SET last_intent=$2,pending_quote=NULL,active_line=NULL,claim_text=$3 WHERE id=$1',
          [id, intent, claim]);
      }
      setDecision('order-selection-required');
      return 'Please choose one order number so I can look up the right item.';
    }
    const { matches, needsSelection } = await retry('getOrder',
      () => findOrders(db, { accountId: account.id, session, intent, orderNumber, text, claim, date: date() }),
      ({ matches, needsSelection }) => ({ matches: matches.length === 1 ? 'one' : matches.length ? 'multiple' : 'none',
        needsSelection: Boolean(needsSelection) || matches.length > 1 }));
    const order = matches.length === 1 && !needsSelection ? matches[0] : null;
    if (!order && orderNumber && matches.length === 0) {
      await db.query('UPDATE sessions SET pending_quote=NULL,active_line=NULL,last_intent=$2,claim_text=$3 WHERE id=$1', [id, intent, claim]);
      return 'I couldn’t verify that order for this demo account. Check the order number or select the correct account.';
    }
    if (!order) {
      await db.query('UPDATE sessions SET last_intent=$2,pending_quote=NULL,active_line=NULL,claim_text=$3 WHERE id=$1', [id, intent, claim]);
      setDecision('order-selection-required');
      return orderChoices(matches);
    }
    if (order) {
      await db.query('UPDATE sessions SET active_line=$2,last_intent=$3,claim_text=NULL,' +
        'pending_quote=CASE WHEN active_line IS DISTINCT FROM $2 OR $3 = $4 THEN NULL ELSE pending_quote END WHERE id=$1',
      [id, order.id, intent, 'damage']);
      const previous = await one(db, 'SELECT reference FROM refunds WHERE session_id=$1 AND line_id=$2', [id, order.id]);
      const receipt = previous?.reference ?? order.refund_reference;
      if (receipt && ['status', 'confirm', 'damage', 'return'].includes(intent)) {
        setDecision('existing-refund');
        return 'The simulated refund for ' + order.product_name + ' (' + amount(order.paid_cents, order.currency) +
          ') is complete. Refund reference: ' + receipt + '.';
      }
    }
    if (intent === 'status') return 'There’s no completed refund recorded for ' + order.product_name + '.';
    if (intent === 'confirm' && (!pending || pending.expiresAt <= now())) {
      return 'The quote is missing or has expired. Ask for a new refund quote before confirming.';
    }
    const purpose = ['confirm', 'damage'].includes(intent) ? 'damage' : 'information';
    let query = intent === 'confirm' ? pending.query : intent === 'damage' ? claim : text;
    const search = (searchQuery, feedback = null) => retry('searchPolicies', () => searchPolicies(db, embedding, {
      query: searchQuery, tier: account.effectiveTier, sellerType: order.seller_type,
      sellerId: order.seller_id, purpose,
    }, signal), ({ decision, candidates, evidence }) => ({ decision, candidates, evidence, feedback }),
    intent === 'confirm' ? 'refund' : 'policy');
    let result = await search(query);
    setDecision(result.decision);
    const citations = (evidenceResult) => [...evidenceResult.evidence,
      ...evidenceResult.candidates.filter((p) => p.topic === 'marketplace' && p.score >= embedding.threshold)];
    if (intent === 'return') return escalate('return-needs-review', order, citations(result));
    const evaluatedOn = date();
    let eligibility;
    if (intent === 'confirm') {
      eligibility = damageEligibility(result, order, evaluatedOn);
    } else {
      try {
        ({ eligibility, result, query } = await reviewDamage({
          firstResult: result, query, order, tier: account.effectiveTier, date: evaluatedOn, search, signal, recordUsage,
          step: (agent, name, operation, summarize) => retry(name, operation, summarize, agent),
        }));
      } catch (error) {
        if (signal.aborted || !['assessDamagePolicy', 'reviewDamageProposal'].includes(runtime.failedStep)) throw error;
        return escalate('specialist-unavailable', order, citations(result));
      }
    }
    if (eligibility.decision === 'review') return escalate(eligibility.reason, order, citations(result));
    if (eligibility.decision === 'decline') {
      setDecision('declined');
      return 'The damage report is outside the ' + eligibility.days + '-calendar-day window for ' + account.effectiveTier +
        ' orders. Policy: ' + citationText(result.evidence.slice(0, 1)) + '.';
    }
    if (intent === 'confirm') {
      let refund;
      try {
        refund = await tool('issueMockRefund', () => issueMockRefund(id, account, order, pending, result.evidence, signal),
          (saved) => ({ committed: Boolean(saved) }));
      } catch (error) {
        if (signal.aborted) throw error;
        refund = await tool('checkRefundCommit', () => one(db, 'SELECT * FROM refunds WHERE session_id=$1 AND line_id=$2',
          [id, order.id]), (saved) => ({ committed: Boolean(saved) }));
        if (!refund) throw error;
      }
      if (!refund) return 'The quote or applicable terms have changed. Ask for a new refund quote before confirming.';
      setDecision('refund-committed');
      return 'Your simulated refund of ' + amount(refund.paid_cents, refund.currency) + ' for ' + order.product_name +
        ' is complete. Refund reference: ' + refund.reference + '.';
    }
    signal.throwIfAborted();
    await db.query('UPDATE sessions SET pending_quote=$2 WHERE id=$1', [id, JSON.stringify({
      id: randomUUID(), sessionId: id, lineId: order.id, paidCents: order.paid_cents, currency: order.currency,
      expiresAt: now() + quoteMinutes * 60_000, query,
      versions: result.evidence.map((p) => [p.id, p.version, p.policyHash].join('/')).sort().join('|'),
    })]);
    setDecision('quoted');
    return 'I can offer a simulated refund of ' + amount(order.paid_cents, order.currency) + ' for your ' + order.product_name +
      '. Please confirm to submit it.\n\nPolicy: ' + citationText(result.evidence) + '.';
  }
}
