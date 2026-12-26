import { html, api, usePoll, useAction, money, code, clock, Notice, STATUS } from './lib.js';

const NEXT = { PLACED: ['ACCEPTED', 'Accept order'], ACCEPTED: ['READY', 'Food is ready'] };

export function Kitchen({ session }) {
  const { token } = session;
  const [orders, error, refresh] = usePoll(() => api(token, 'GET', '/api/orders').then((r) => r.orders), 2500, [token]);
  const open = (orders ?? []).filter((o) => !['DELIVERED', 'CANCELLED', 'PICKED_UP'].includes(o.status)).reverse();
  const out = (orders ?? []).filter((o) => ['DELIVERED', 'CANCELLED', 'PICKED_UP'].includes(o.status)).slice(0, 8);
  return html`<div class="stack"><${Notice}>${error}</${Notice}>
    ${orders && !open.length ? html`<p class="empty">No open orders. New ones appear here by themselves.</p>` : null}
    ${open.length ? html`<div class="rail">${open.map((o) => html`<${Ticket} key=${o.id} o=${o} token=${token} refresh=${refresh} />`)}</div>` : null}
    ${out.length ? html`<section class="panel"><h2>Left the kitchen</h2><ul class="list">${out.map((o) => html`<li key=${o.id} class="row between"><span><span class="code">${code(o.id)}</span> <span class="muted small">${clock(o.created_at)}</span></span><span class="tag ${o.status === 'CANCELLED' ? 'bad' : ''}">${STATUS[o.status]}</span></li>`)}</ul></section>` : null}
  </div>`;
}

function Ticket({ o, token, refresh }) {
  const { busy, error, run } = useAction();
  const move = (status) => run(async () => { try { await api(token, 'POST', `/api/orders/${o.id}/status`, { status }); } finally { await refresh(); } });
  const unpaid = o.status === 'PLACED' && o.payment_status !== 'PAID';
  const next = NEXT[o.status];
  return html`<article class="ticket"><div class="row between"><span class="code">${code(o.id)}</span><span class="muted small num">${clock(o.created_at)}</span></div>
    <ul>${o.items.map((i) => html`<li>${i.quantity} × ${i.name}</li>`)}</ul>
    <p class="small muted">${money(o.total)}, ${unpaid ? 'waiting for payment' : 'paid'}</p>
    ${o.status === 'READY' ? html`<p><span class="tag ${o.rider_id ? '' : 'warn'}">${o.rider_id ? 'Rider is coming' : 'Finding a rider'}</span></p>` : null}
    <${Notice}>${error}</${Notice}>
    ${next ? html`<button class="btn go" disabled=${busy || unpaid} onClick=${() => move(next[0])}>${next[1]}</button>` : null}
    <button class="btn quiet" disabled=${busy} onClick=${() => confirm(`Cancel order ${code(o.id)}?`) && move('CANCELLED')}>Cancel order</button></article>`;
}
