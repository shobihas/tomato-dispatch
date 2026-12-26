import { html, api, usePoll, code, mins, Notice, STATUS } from './lib.js';

const REASON = { PAYMENT_PENDING: 'Payment pending', RESTAURANT_SLOW_TO_ACCEPT: 'Slow to accept', KITCHEN_DELAY: 'Kitchen delay', NO_RIDER_AVAILABLE: 'No rider available',
  RIDERS_NOT_ACCEPTING: 'Riders not accepting', RIDER_SLOW_TO_PICKUP: 'Slow pickup', SLOW_DELIVERY: 'Slow delivery', RIDER_OFFLINE: 'Rider offline', LONG_ROUTE: 'Long route' };

export function Ops({ session }) {
  const [d, error] = usePoll(() => Promise.all([api(session.token, 'GET', '/api/ops/dispatch'), api(session.token, 'GET', '/api/ops/delays')]), 5000, [session.token]);
  if (!d) return html`<${Notice}>${error}</${Notice}>`;
  const [now, late] = d;
  return html`<div class="stack"><${Notice}>${error}</${Notice}>
    <dl class="stats num"><div><dt>Riders online</dt><dd>${now.riders_online}</dd></div><div><dt>Orders without a rider</dt><dd>${now.orders_waiting}</dd></div>
      <div><dt>Offers unanswered</dt><dd>${now.pending_offers}</dd></div><div><dt>Late orders</dt><dd>${late.total}</dd></div></dl>
    <section class="panel stack"><h2>Why orders are late</h2>
      ${late.total ? html`<div class="row">${Object.entries(late.by_reason).sort((a, b) => b[1] - a[1]).map(([r, n]) => html`<span class="tag warn">${REASON[r] ?? r}: ${n}</span>`)}</div>
        <div class="scroll"><table><thead><tr><th>Order</th><th>Status</th><th>Late by</th><th>Cause</th></tr></thead><tbody class="num">${late.orders.map((o) => html`<tr key=${o.order_id}><td class="code" title=${o.order_id}>${code(o.order_id)}</td><td>${STATUS[o.status]}</td><td>${mins(o.late_by_seconds)} min</td><td>${REASON[o.reason] ?? o.reason}</td></tr>`)}</tbody></table></div>`
        : html`<p class="empty">Nothing is late. Orders past their promised time are listed here with the cause.</p>`}</section></div>`;
}
