import { damageOrigin, getOrderNumbers, hasReturnReason, localIntent } from './model.mjs';

const registry = {
  refund: { intents: ['damage', 'refund-request', 'refund-reason', 'return', 'status', 'confirm', 'cancel'], available: true },
  orders: { intents: ['orders'], available: false },
  faq: { intents: ['policy'], available: true },
  support: { intents: ['human', 'other', 'clarify'], available: true },
};

const agentFor = (intent) => Object.keys(registry).find((name) => registry[name].intents.includes(intent)) ?? 'support';
const clarify = 'I can help with an order, a refund, or a store policy. Which would you like to do first?';

export async function understandRequest(text, session, model, signal) {
  const priorIntent = session.last_intent === 'return' && !session.active_line && !session.claim_text
    ? 'refund-request' : session.last_intent;
  const recognized = localIntent(text, priorIntent);
  const origin = damageOrigin(text);
  const refundInProgress = Boolean(session.pending_quote || session.claim_text || priorIntent === 'refund-reason');
  const afterDeliveryReport = origin === 'after-delivery' && (recognized === 'return' || refundInProgress);
  const waitingForOrder = !session.active_line && ['damage', 'return', 'refund-request'].includes(priorIntent);
  const canContinue = waitingForOrder && ['clarify', priorIntent].includes(recognized) && !origin && !hasReturnReason(text);
  const orderReferences = getOrderNumbers(text, { allowBare: canContinue });
  const selectingOrder = canContinue && Boolean(orderReferences.length || session.pending_order_choices?.length);
  const answeringReason = session.last_intent === 'refund-reason' && Boolean(session.active_line) &&
    ['clarify', 'refund-request', 'refund-reason', 'return', 'damage'].includes(recognized) &&
    !(recognized === 'refund-request' && orderReferences.length);
  const reasonIntent = ['return', 'damage'].includes(recognized) ? recognized : 'refund-reason';
  const explicit = afterDeliveryReport ? 'return' : answeringReason ? reasonIntent : selectingOrder ? priorIntent : recognized;
  const choice = afterDeliveryReport || selectingOrder || answeringReason || ['confirm', 'cancel', 'refund-request', 'refund-reason'].includes(explicit)
    ? { intent: explicit, model: 'local-rules' }
    : await model(text, priorIntent, signal);
  const clarity = choice.clarity ?? (choice.intent === 'clarify' ? 'ambiguous' : 'clear');
  return {
    ...choice, intent: clarity === 'ambiguous' ? 'clarify' : choice.intent, clarity, orderReferences, selectingOrder, answeringReason,
    context: answeringReason ? 'refund-reason' : selectingOrder ? 'order-selection' : session.pending_quote ? 'refund-quote' : 'new-request',
    explicit,
  };
}

export async function routeRequest({ request, handlers, tool, escalate }) {
  const dispatch = (intent, from = null, reason = null) => tool('routeRequest', async () => {
    const agent = agentFor(intent);
    return { agent, intent, available: registry[agent].available, from, reason };
  }, ({ agent, ...detail }) => ({ ...detail, target: agent }), 'router');

  // Each endpoint can reject a clearly out-of-domain request before any business work.
  async function visit(route) {
    if (route.agent === 'support' && route.intent === 'clarify') return { answer: clarify };
    const explicit = request.explicit;
    if (!['clarify', 'other', 'confirm', 'cancel'].includes(explicit) && agentFor(explicit) !== route.agent) {
      return { reroute: explicit, reason: 'different-request-goal' };
    }
    if (!route.available) {
      return { answer: 'Order tracking and purchase-history viewing aren’t available in this demo. I can help with a refund or store policy.' };
    }
    if (route.agent === 'support') return { answer: route.intent === 'human'
      ? await escalate('customer-requested', null)
      : 'That request is outside this demo. I can help with refunds and store policies, or open a human support ticket if you ask.' };
    const result = await handlers[route.agent](route.intent);
    return typeof result === 'string' ? { answer: result } : result;
  }

  const first = await dispatch(request.intent);
  const result = await visit(first);
  if (!result.reroute) return result.answer;
  const next = await dispatch(result.reroute, first.agent, result.reason);
  if (next.agent === first.agent) return clarify;
  const second = await visit(next);
  return second.answer ?? clarify;
}
