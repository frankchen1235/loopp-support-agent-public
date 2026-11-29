import { addDays } from './data.mjs';

function matchingProducts(rows, text) {
  const words = new Set(text.toLowerCase().match(/[a-z0-9]+/g));
  const named = rows.filter((row) => text.toLowerCase().includes(row.product_name.toLowerCase()));
  if (named.length) return named;
  return rows.filter((row) => words.has(row.product_type.toLowerCase()));
}

const positionWords = ['first', 'second', 'third', 'fourth', 'fifth'];
const wordsIn = (value) => value.toLowerCase().match(/[a-z0-9]+/g) ?? [];

function selectFromOptions(options, text, orderNumber) {
  const listed = options.filter(Boolean);
  if (/\b(?:not|never|neither|except|or|don.t|isn.t|wasn.t)\b/i.test(text)) return [];
  const words = new Set(wordsIn(text));
  const signals = [];
  if (orderNumber) signals.push(listed.filter((order) => order.order_id === orderNumber));
  const positions = [];
  const ordinalOptions = /\b(first|second|third|fourth|fifth|last)(?=\s+(?:one|option|order|pair|item|please)\b|\s*(?:[,.!]|$))/gi;
  for (const [, position] of text.toLowerCase().matchAll(ordinalOptions)) {
    positions.push(position === 'last' ? options.length - 1 : positionWords.indexOf(position));
  }
  const numberedOptions = /\b(option|number|choice)\s+(?:([1-5])(?:st|nd|rd|th)?\b|(one|two|three|four|five)\b)/gi;
  const numberWords = ['one', 'two', 'three', 'four', 'five'];
  for (const [, label, digit, word] of text.toLowerCase().matchAll(numberedOptions)) {
    if (label === 'number' && orderNumber) continue;
    positions.push(digit ? Number(digit) - 1 : numberWords.indexOf(word));
  }
  const explicitPositions = [...new Set(positions)];
  if (explicitPositions.length > 1) return [];
  if (explicitPositions.length) signals.push([options[explicitPositions[0]]]);

  const named = matchingProducts(listed, text);
  if (named.length) {
    signals.push(named);
  } else {
    const productTokens = listed.map((order) => wordsIn(order.product_name).filter((token) =>
      !wordsIn(order.product_type).includes(token)));
    const mentions = listed.filter((_order, index) => productTokens[index].some((token) => words.has(token)));
    if (mentions.length) signals.push(mentions);
  }
  if (!signals.length) return [];
  return listed.filter((order) => signals.every((matches) => matches.includes(order)));
}

export async function findOrders(db, { accountId, session, intent, orderNumber, text, claim, date, selectingOrder, answeringReason }) {
  const { rows } = await db.query('SELECT *,delivered_on::text AS delivered_on FROM order_lines WHERE owner_id=$1 ORDER BY id',
    [accountId]);
  if (intent === 'confirm') {
    return { matches: rows.filter((row) => row.id === (session.pending_quote?.lineId ?? session.active_line)) };
  }
  const eligibleRows = intent === 'refund-request' || answeringReason ? rows.filter((row) => row.delivered_on <= date) : rows;
  if (selectingOrder && session.pending_order_choices?.length) {
    const options = session.pending_order_choices.map((id) => eligibleRows.find((row) => row.id === id));
    return { matches: selectFromOptions(options, text, orderNumber), options: options.filter(Boolean) };
  }
  const products = matchingProducts(eligibleRows, text);
  if (answeringReason) {
    const matches = eligibleRows.filter((row) => row.id === session.active_line &&
      (!orderNumber || row.order_id === orderNumber) && (!products.length || products.includes(row)));
    return { matches };
  }
  if (orderNumber) {
    const claimedProducts = intent === 'damage' && claim ? matchingProducts(eligibleRows, claim) : [];
    const matches = eligibleRows.filter((row) => row.order_id === orderNumber &&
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
  if (intent === 'damage' || intent === 'refund-request') return { matches: eligibleRows, needsSelection: true };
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
  const options = matches.map((row, index) => (index + 1) + '. ' + row.order_id + ', ' + row.product_name + ', delivered ' + row.delivered_on);
  const intro = matches.length > 1 ? 'I found several matching orders. ' : '';
  return intro + 'Which item or order number should I look up?\n' + options.join('\n') +
    '\nYou can say the order number, the product name, or the option number.';
}
