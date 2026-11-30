import { randomUUID } from 'node:crypto';
import { one } from './data.mjs';
import { damageOrigin, hasReturnReason, isConfirmation, isDamageClaim } from './model.mjs';
import { citationText, searchPolicies, damageEligibility } from './policies.mjs';
import { findOrders, orderChoices } from './orders.mjs';

const quoteMinutes = 10;
const askReason = 'What’s the reason for the refund? For example, did it arrive damaged, or did you change your mind?';
const askOrigin = 'Was the item already damaged when it arrived, or did the damage happen afterward?';
export const amount = (cents, currency) => currency + ' ' + Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');

export function createRefundAgent({ db, embedding, reviewDamage, issueMockRefund, date, now }) {
  return async function refund({ session, account, text, intent, orderNumbers, selectingOrder, answeringReason,
    signal, runtime, recordUsage, escalate, setDecision }) {
    const id = session.id;
    const tool = (name, operation, summarize) => runtime.run(name, operation, summarize, 'refund');
    const retry = (name, operation, summarize, role = 'refund') => runtime.retry(name, operation, summarize, role);
    if (intent === 'cancel') {
      await db.query('UPDATE sessions SET pending_quote=NULL,claim_text=NULL,pending_order_choices=NULL,last_intent=NULL WHERE id=$1', [id]);
      return session.pending_quote ? 'I cleared the pending refund quote. If you already confirmed a refund, you can still look up its reference.'
        : 'I stopped the refund request.';
    }
    const pending = session.pending_quote;
    const origin = damageOrigin(text);
    if (origin === 'after-delivery') {
      await db.query('UPDATE sessions SET pending_quote=NULL,claim_text=NULL,pending_order_choices=NULL,last_intent=NULL WHERE id=$1', [id]);
      setDecision('damage-after-delivery');
      return 'Damage that happened after delivery doesn’t qualify for an automatic refund under the damaged-delivery policy. You can ask for human support if you’d like us to review the case.';
    }
    if (origin === 'unclear' && ['damage', 'refund-reason'].includes(intent)) {
      await db.query("UPDATE sessions SET pending_quote=NULL,claim_text=NULL,pending_order_choices=NULL,last_intent='refund-reason' WHERE id=$1", [id]);
      setDecision('damage-origin-required');
      return askOrigin;
    }
    if (intent === 'refund-reason' || (intent === 'confirm' && !pending && session.last_intent === 'refund-reason')) {
      setDecision('refund-reason-required');
      return askReason;
    }
    const [orderNumber] = orderNumbers;
    const reportedReason = !selectingOrder && (isDamageClaim(text) || hasReturnReason(text)) ? text : null;
    const claim = reportedReason ?? (selectingOrder || orderNumber ? session.claim_text : null);
    if (intent === 'damage' && !isDamageClaim(claim)) return askOrigin;
    if (intent === 'confirm' && (!isConfirmation(text) || !pending && !session.active_line)) {
      return 'I don’t have a refund quote to confirm. Tell me which item arrived damaged.';
    }
    if (orderNumbers.length > 1) {
      if (['damage', 'refund-request', 'return'].includes(intent) && !selectingOrder && !answeringReason) {
        await db.query('UPDATE sessions SET last_intent=$2,pending_quote=NULL,active_line=NULL,claim_text=$3,pending_order_choices=NULL WHERE id=$1',
          [id, intent, claim]);
      }
      setDecision('order-selection-required');
      return 'Please choose one order number so I can look up the right item.';
    }
    const { matches, needsSelection, options } = await retry('getOrder',
      () => findOrders(db, { accountId: account.id, session, intent, orderNumber, text, claim, date: date(), selectingOrder, answeringReason }),
      ({ matches, needsSelection }) => {
        const order = matches.length === 1 && !needsSelection ? matches[0] : null;
        return { matches: matches.length === 1 ? 'one' : matches.length ? 'multiple' : 'none',
          needsSelection: Boolean(needsSelection) || matches.length > 1,
          ...(order && { orderNumber: order.order_id, productName: order.product_name }) };
      });
    const order = matches.length === 1 && !needsSelection ? matches[0] : null;
    if (!order && answeringReason) {
      setDecision('refund-reason-required');
      return 'I couldn’t match that to the selected order. ' + askReason;
    }
    if (!order && orderNumber && matches.length === 0 && !options?.some((item) => item.order_id === orderNumber)) {
      if (!selectingOrder) {
        await db.query('UPDATE sessions SET pending_quote=NULL,active_line=NULL,last_intent=$2,claim_text=$3,pending_order_choices=NULL WHERE id=$1',
          [id, intent, claim]);
      }
      return 'I couldn’t verify that order for this demo account. Check the order number or select the correct account.';
    }
    if (!order) {
      const candidates = options ?? matches;
      const listed = candidates.length && candidates.length <= 5 ? candidates.map((item) => item.id) : null;
      await db.query('UPDATE sessions SET last_intent=$2,pending_quote=NULL,active_line=NULL,claim_text=$3,pending_order_choices=$4 WHERE id=$1',
        [id, intent, claim, listed]);
      setDecision('order-selection-required');
      if (intent === 'refund-request' && !candidates.length) return 'I couldn’t find a delivered order for this demo account.';
      return orderChoices(candidates);
    }
    const previous = await one(db, 'SELECT reference FROM refunds WHERE session_id=$1 AND line_id=$2', [id, order.id]);
    const receipt = previous?.reference ?? order.refund_reference;
    const nextIntent = intent === 'refund-request' ? (receipt ? 'status' : 'refund-reason') : intent;
    await db.query('UPDATE sessions SET active_line=$2,last_intent=$3,claim_text=NULL,pending_order_choices=NULL,' +
      "pending_quote=CASE WHEN active_line IS DISTINCT FROM $2 OR $4 IN ('damage','refund-request','return') THEN NULL ELSE pending_quote END WHERE id=$1",
    [id, order.id, nextIntent, intent]);
    if (receipt) {
      setDecision('existing-refund');
      return 'Your ' + order.product_name + ' was already refunded for ' + amount(order.paid_cents, order.currency) +
        ' in this demo. Refund reference: ' + receipt + '.';
    }
    if (intent === 'refund-request') {
      setDecision('refund-reason-required');
      return 'You selected ' + order.product_name + ' (' + order.order_id + '). ' + askReason;
    }
    if (intent === 'status') return 'There’s no completed refund recorded for ' + order.product_name + '.';
    if (intent === 'confirm' && (!pending || pending.expiresAt <= now() || !isDamageClaim(pending.claim))) {
      if (pending) await db.query('UPDATE sessions SET pending_quote=NULL WHERE id=$1', [id]);
      return 'The quote is missing, expired, or no longer valid. Ask for a new refund quote before confirming.';
    }
    const purpose = ['confirm', 'damage'].includes(intent) ? 'damage' : 'information';
    let query = intent === 'confirm' ? pending.query : claim ?? text;
    if (answeringReason && intent === 'damage') query += '\nRefund request for ' + order.product_name + '.';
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
      expiresAt: now() + quoteMinutes * 60_000, claim, query,
      versions: result.evidence.map((p) => [p.id, p.version, p.policyHash].join('/')).sort().join('|'),
    })]);
    setDecision('quoted');
    return 'I can offer a simulated refund of ' + amount(order.paid_cents, order.currency) + ' for your ' + order.product_name +
      '. Please confirm to submit it.\n\nPolicy: ' + citationText(result.evidence) + '.';
  }
}
