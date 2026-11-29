export const toolNames: Record<string, string> = {
  verifyAccount: 'Verify account', selectNextStep: 'Identify request', getOrder: 'Find order',
  searchPolicies: 'Search support policies', issueMockRefund: 'Submit simulated refund',
  createEscalationTicket: 'Open support ticket', checkRefundCommit: 'Check saved refund',
  assessDamagePolicy: 'Assess damage policy', reviewDamageProposal: 'Review refund proposal',
  routeRequest: 'Route to support agent',
};
export const agentNames: Record<string, string> = {
  supervisor: 'Supervisor', policy: 'Policy Agent', review: 'Review Agent',
  reasoning: 'Request understanding', router: 'Request Router', refund: 'Refund Agent', faq: 'Policy FAQ Agent',
  orders: 'Order & Delivery Agent', support: 'General support',
};
const decisions: Record<string, string> = {
  apply: 'Apply scoped evidence', 'missing-evidence': 'Evidence missing',
  accept: 'Accept proposal', recheck: 'Request policy recheck', refer: 'Refer to human review',
};

export function stepLabel(tool: string, agent: unknown) {
  const name = typeof agent === 'string' ? agentNames[agent] : undefined;
  const label = toolNames[tool] ?? tool;
  return name ? name + ' · ' + label : label;
}

export function traceDecision(tool: string, detail: Record<string, unknown> | null) {
  if (tool === 'routeRequest' && typeof detail?.target === 'string') {
    const name = agentNames[detail.target] ?? detail.target;
    return (detail.from ? 'Reassigned to ' : 'Assigned to ') + name + (detail.available === false ? ' (reserved)' : '');
  }
  if (tool === 'searchPolicies' && detail?.feedback) return 'Targeted policy recheck';
  const decision = detail?.decision;
  return typeof decision === 'string' ? decisions[decision] : undefined;
}
