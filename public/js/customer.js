import { html, useState, useEffect, useRef, api, usePoll, useAction, money, code, clock, mins, Notice, STATUS, Map } from './lib.js';

const ACTIVE = (o) => !['DELIVERED', 'CANCELLED'].includes(o.status);

export function Customer({ session, config, kitchen }) {
  const { token } = session;
  const [orders, error, refresh] = usePoll(() => api(token, 'GET', '/api/orders').then((r) => r.orders), 10_000, [token]);
  const [openId, setOpenId] = useState(null);
  if (openId) return html`<${Tracking} key=${openId} id=${openId} token=${token} config=${config} back=${() => { setOpenId(null); refresh(); }} />`;
  return html`<div class="stack">
    <${Notice}>${error}</${Notice}>
    <${Shop} token=${token} config=${config} kitchen=${kitchen} onPlaced=${setOpenId} />
    ${orders?.length ? html`<section class="panel"><h2>Your orders</h2><ul class="list">${orders.map((o) => html`<li key=${o.id}>
      <button class="pick" onClick=${() => setOpenId(o.id)}><span><strong>${o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}</strong>
        <br /><span class="muted small">${clock(o.created_at)}, ${money(o.total)}</span></span>
        <span class="tag ${o.status === 'CANCELLED' ? 'bad' : ACTIVE(o) ? 'warn' : ''}">${STATUS[o.status]}</span></button></li>`)}</ul></section>` : null}
  </div>`;
}

function Shop({ token, config, kitchen, onPlaced }) {
  const [list, setList] = useState(null);
  const [shop, setShop] = useState(kitchen ?? null);
  const [menu, setMenu] = useState(null);
  const [cart, setCart] = useState({});
  const [failed, setFailed] = useState(null);
  const { busy, error, run } = useAction();
  // One key per basket: a retry after a dropped connection returns the same order instead of a second one.
  const key = useRef(crypto.randomUUID());
  useEffect(() => { if (!kitchen) api(null, 'GET', '/api/restaurants').then((r) => setList(r.restaurants), (e) => setFailed(e.message)); }, []);
  useEffect(() => {
    setMenu(null); setCart({}); setFailed(null);
    if (shop) api(null, 'GET', `/api/restaurants/${shop.id}/menu`).then((r) => setMenu(r.items), (e) => setFailed(e.message));
  }, [shop?.id]);
  const change = (id, by) => { key.current = crypto.randomUUID(); setCart((c) => ({ ...c, [id]: Math.max(0, Math.min(20, (c[id] ?? 0) + by)) })); };
  const chosen = (menu ?? []).filter((m) => cart[m.id]);
  const total = chosen.reduce((s, m) => s + m.price * cart[m.id], 0);

  const order = () => run(async () => {
    const o = await api(token, 'POST', '/api/orders', { restaurant_id: shop.id, items: chosen.map((m) => ({ menu_item_id: m.id, quantity: cart[m.id] })) }, { 'idempotency-key': key.current });
    // If payment fails the order still opens, and can be paid from there.
    if (config.mock_payments) await api(token, 'POST', '/api/payments/mock/pay', { order_id: o.id }).catch(() => {});
    key.current = crypto.randomUUID();
    onPlaced(o.id);
  });

  if (!shop) return html`<section class="panel"><h2>Choose a restaurant</h2><${Notice}>${failed}</${Notice}>
    ${list?.length === 0 ? html`<p class="empty" style="margin-top:.75rem">No restaurants have joined yet. Create a restaurant account to add the first.</p>` : null}
    <ul class="list">${list?.map((r) => html`<li key=${r.id}><button class="pick" onClick=${() => setShop(r)}><strong>${r.name}</strong><span class="muted small">about ${r.prep_minutes} min to cook</span></button></li>`)}</ul></section>`;
  return html`<section class="panel stack">
    <div class="row between"><h2>${shop.name}</h2>${kitchen ? null : html`<button class="btn quiet" onClick=${() => setShop(null)}>Other restaurants</button>`}</div>
    <${Notice}>${failed ?? error}</${Notice}>
    ${menu?.length === 0 ? html`<p class="empty">This restaurant has no dishes yet.</p>` : null}
    <ul class="list">${menu?.map((m) => html`<li key=${m.id} class="row between"><span><strong>${m.name}</strong><br /><span class="muted num">${money(m.price)}</span></span>
      <span class="stepper"><button aria-label="Remove one ${m.name}" disabled=${!cart[m.id]} onClick=${() => change(m.id, -1)}>−</button>
        <span class="num" aria-live="polite">${cart[m.id] ?? 0}</span><button aria-label="Add one ${m.name}" onClick=${() => change(m.id, 1)}>+</button></span></li>`)}</ul>
    <button class="btn go wide num" disabled=${!total || busy} onClick=${order}>${busy ? 'Placing order' : total ? `${config.mock_payments ? 'Pay' : 'Order for'} ${money(total)}` : 'Add a dish to order'}</button>
    ${config.mock_payments && total ? html`<p class="muted small">Test payment. No money is taken.</p>` : null}
  </section>`;
}

const STOPS = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
function headline(o) {
  if (o.status === 'PLACED') return o.payment_status === 'PAID' ? 'Waiting for the kitchen to accept' : 'Waiting for payment';
  if (o.status === 'ACCEPTED') return 'The kitchen is cooking';
  if (o.status === 'READY') return o.rider_id ? 'Your rider is heading to the kitchen' : 'Food is ready. Finding you a rider';
  if (o.status === 'PICKED_UP') return o.rider_location && !o.rider_location.online ? 'On the way. We have lost the rider’s signal' : 'Your food is on the way';
  return o.status === 'DELIVERED' ? 'Delivered. Enjoy your meal' : 'This order was cancelled';
}

function Tracking({ id, token, config, back }) {
  const [order, setOrder] = useState(null);
  const [failed, setFailed] = useState(null);
  const [offline, setOffline] = useState(false);
  const { busy, error, run } = useAction();
  useEffect(() => {
    let source, gone = false;
    api(token, 'GET', `/api/orders/${id}`).then((o) => {
      if (gone) return;
      setOrder(o);
      if (!ACTIVE(o)) return;
      source = new EventSource(`/api/orders/${id}/track?token=${encodeURIComponent(token)}`);
      source.onopen = () => setOffline(false);
      source.onmessage = (e) => {
        const { type, order_id, at, ...live } = JSON.parse(e.data);
        setOffline(false);
        setOrder((prev) => ({ ...prev, ...live }));
        if (!ACTIVE(live)) source.close();
      };
      source.onerror = () => setOffline(true); // the browser reconnects by itself
    }, (e) => setFailed(e.message));
    return () => { gone = true; source?.close(); };
  }, [id]);

  const backButton = html`<button class="btn quiet" style="justify-self:start;padding-left:0" onClick=${back}>← Back to ordering</button>`;
  if (!order) return html`<div class="stack">${backButton}<${Notice}>${failed}</${Notice}></div>`;
  const at = STOPS.indexOf(order.status);
  return html`<div class="stack">${backButton}
    <section class="panel stack">
      <div class="row between" style="align-items:flex-start;flex-wrap:nowrap"><div aria-live="polite"><h2>${headline(order)}</h2><p class="muted small">Order <span class="code">${code(order.id)}</span>, ${money(order.total)}</p></div>
        ${order.eta_seconds != null ? html`<div style="text-align:right"><div class="eta num">${mins(order.eta_seconds)}<span style="font-size:1rem;letter-spacing:0"> min</span></div><span class="muted small num">by ${clock(order.eta_at)}</span></div>` : null}</div>
      ${order.status === 'CANCELLED' ? (order.payment_status === 'REFUND_PENDING' ? html`<p>Your refund is pending.</p>` : null)
        : html`<ol class="road">${STOPS.map((s, i) => html`<li class=${i < at || order.status === 'DELIVERED' ? 'past' : i === at ? 'now' : ''} aria-current=${i === at ? 'step' : undefined}>${STATUS[s]}</li>`)}</ol>`}
      ${offline ? html`<p class="notice" role="status">Live updates paused. Reconnecting.</p>` : null}
      <${Notice}>${error}</${Notice}>
      ${ACTIVE(order) ? html`<${Map} label="Live map of your order" points=${[
        { key: 'k', kind: 'kitchen', label: 'Restaurant', ...order.pickup }, { key: 'h', kind: 'home', label: 'You', ...order.dropoff },
        order.rider_location && { key: 'r', kind: 'rider', label: 'Rider', lat: order.rider_location.lat, lng: order.rider_location.lng }]} />
        <p class="legend small muted"><span style="--c:var(--leaf)">Kitchen</span><span style="--c:var(--ink)">You</span>${order.rider_location ? html`<span style="--c:var(--red)">Rider</span>` : null}</p>` : null}
      ${order.status === 'PLACED' ? html`<div class="row">
        ${config.mock_payments && order.payment_status !== 'PAID' ? html`<button class="btn go" disabled=${busy} onClick=${() => run(() => api(token, 'POST', '/api/payments/mock/pay', { order_id: id }))}>Pay ${money(order.total)}</button>` : null}
        <button class="btn" disabled=${busy} onClick=${() => run(async () => { const o = await api(token, 'POST', `/api/orders/${id}/status`, { status: 'CANCELLED' }); setOrder((p) => ({ ...p, ...o, eta_seconds: null })); })}>Cancel order</button></div>` : null}
    </section>
    <${Support} id=${id} token=${token} />
  </div>`;
}

function Support({ id, token }) {
  const [log, setLog] = useState([]);
  const [text, setText] = useState('');
  const { busy, error, run } = useAction();
  const ask = (question) => run(async () => {
    if (!question.trim()) return;
    setLog((l) => [...l, { me: true, text: question }]);
    setText('');
    const r = await api(token, 'POST', '/api/support/ask', { question, order_id: id });
    setLog((l) => [...l, { text: r.answer }]);
  });
  return html`<section class="panel stack"><h2>Need help?</h2>
    ${log.length ? html`<div class="chat" aria-live="polite">${log.map((m) => html`<p class=${m.me ? 'me' : 'bot'}>${m.text}</p>`)}</div>` : null}
    <${Notice}>${error}</${Notice}>
    <div class="row">${['Where is my order?', 'Why is it late?'].map((q) => html`<button class="btn" disabled=${busy} onClick=${() => ask(q)}>${q}</button>`)}</div>
    <form class="ask" onSubmit=${(e) => { e.preventDefault(); ask(text); }}><input aria-label="Your question" placeholder="Ask about this order" maxlength="1000" value=${text} onInput=${(e) => setText(e.target.value)} /><button class="btn" disabled=${busy || !text.trim()}>Ask</button></form>
  </section>`;
}
