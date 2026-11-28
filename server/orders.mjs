import { addDays } from './data.mjs';

function matchingProducts(rows, text) {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g));
  const named = rows.filter((row) => text.toLowerCase().includes(row.product_name.toLowerCase()));
  if (named.length) return named;
  return rows.filter((row) => words.has(row.product_type.toLowerCase()));
}

export async function findOrders(db, { accountId, session, intent, orderNumber, text, claim, date }) {
  const { rows } = await db.query('SELECT *,delivered_on::text AS delivered_on FROM order_lines WHERE owner_id=$1 ORDER BY id',
    [accountId]);
  if (intent === 'confirm') {
    return { matches: rows.filter((row) => row.id === (session.pending_quote?.lineId ?? session.active_line)) };
  }
  const products = matchingProducts(rows, text);
  if (orderNumber) {
    const claimedProducts = intent === 'damage' && claim ? matchingProducts(rows, claim) : [];
    const matches = rows.filter((row) => row.order_id === orderNumber &&
      (!products.length || products.includes(row)) && (!claimedProducts.length || claimedProducts.includes(row)));
    return { matches };
  }
  if (products.length) {
    if (intent === 'damage' && products.length > 1 && /\byesterday\b/i.test(claim)) {
      const matches = products.filter((row) => row.delivered_on === addDays(date, -1));
      if (matches.length === 1) return { matches };
    }
    return { matches: products };
  }
  if (intent === 'damage') return { matches: rows, needsSelection: true };
  if (session.active_line) return { matches: rows.filter((row) => row.id === session.active_line) };
  if (intent === 'status') {
    const { rows: completed } = await db.query('SELECT line_id FROM refunds WHERE session_id=$1', [session.id]);
    const matches = rows.filter((row) => row.refund_reference || completed.some((refund) => refund.line_id === row.id));
    if (matches.length) return { matches };
  }
  return { matches: rows };
}

export function orderChoices(matches) {
  if (matches.length === 0 || matches.length > 5) return 'Which item or order number should I look up?';
  const options = matches.map((row) => row.order_id + ', ' + row.product_name + ', delivered ' + row.delivered_on);
  const intro = matches.length > 1 ? 'I found several matching orders. ' : '';
  return intro + 'Which item or order number should I look up?\n' + options.join('\n');
}
