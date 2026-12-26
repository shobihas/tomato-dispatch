import { html, useState, useEffect, useRef, api, usePoll, useAction, code, km, mins, metres, Notice, Map } from './lib.js';

const DEMO_SPEED = 60; // metres a second, so a delivery takes under a minute to watch

/** `start` (demo only) replaces GPS with a simulated ride towards the next stop. */
export function Rider({ session, start }) {
  const { token, id } = session;
  const [online, setOnline] = useState(!!start);
  const [pos, setPos] = useState(start ?? null);
  const [gpsError, setGpsError] = useState(null);
  const [me, , refreshMe] = usePoll(() => api(token, 'GET', `/api/riders/${id}`), 3000, [token]);
  const [offers, error, refreshOffers] = usePoll(() => (online ? api(token, 'GET', `/api/riders/${id}/offers`).then((r) => r.offers) : []), 1500, [token, online]);
  const [orders, , refreshOrders] = usePoll(() => api(token, 'GET', '/api/orders').then((r) => r.orders), 5000, [token]);
  const refresh = () => Promise.all([refreshMe(), refreshOffers(), refreshOrders()]);
  const next = me?.route[0];
  const here = useRef(pos), goal = useRef(null);
  goal.current = next?.at ?? null;

  useEffect(() => {
    if (!online) return;
    const every = start ? 2 : 5; // seconds between pings
    let watch;
    if (!start) {
      if (!navigator.geolocation) { setGpsError('This browser cannot share a location.'); setOnline(false); return; }
      watch = navigator.geolocation.watchPosition((p) => { setGpsError(null); here.current = { lat: p.coords.latitude, lng: p.coords.longitude }; setPos(here.current); },
        () => { setGpsError('Turn on location for this site to get offers.'); setOnline(false); }, { enableHighAccuracy: true });
    }
    const ping = () => {
      if (start && goal.current) {
        const d = metres(here.current, goal.current), k = Math.min(1, (DEMO_SPEED * every) / Math.max(d, 1));
        here.current = { lat: here.current.lat + (goal.current.lat - here.current.lat) * k, lng: here.current.lng + (goal.current.lng - here.current.lng) * k };
        setPos(here.current);
      }
      if (here.current) api(token, 'POST', `/api/riders/${id}/location`, here.current).then(() => setGpsError(null), (e) => setGpsError(e.message));
    };
    ping();
    const timer = setInterval(ping, every * 1000);
    return () => { clearInterval(timer); if (watch !== undefined) navigator.geolocation.clearWatch(watch); };
  }, [online]);

  const stops = me?.route ?? [];
  return html`<div class="stack">
    <section class="panel row between"><div><h2>${online ? 'You are online' : 'You are offline'}</h2><p class="muted small">${online ? `Carrying ${stops.filter((s) => s.kind === 'dropoff').length} of ${me?.capacity ?? '–'}` : 'Go online to get offers'}</p></div>
      <button class="btn ${online ? '' : 'go'}" onClick=${() => setOnline(!online)}>${online ? 'Go offline' : 'Go online'}</button></section>
    <${Notice}>${gpsError ?? error}</${Notice}>
    ${offers?.map((o) => html`<${Offer} key=${o.offer_id} offer=${o} token=${token} id=${id} refresh=${refresh} />`)}
    ${pos ? html`<${Map} label="Your route" points=${[...stops.map((s) => ({ key: s.kind + s.order_id, kind: s.kind === 'pickup' ? 'kitchen' : 'home', label: s.kind === 'pickup' ? 'Pick up' : 'Drop off', ...s.at })), { key: 'me', kind: 'rider', label: 'You', ...pos }]} />` : null}
    ${stops.length ? html`<section class="panel"><h2>Your stops</h2><ol class="list">${stops.map((s, i) => html`<${Stop} key=${s.kind + s.order_id} stop=${s} first=${i === 0} pos=${pos}
      ready=${s.kind === 'pickup' || orders?.find((o) => o.id === s.order_id)?.status === 'PICKED_UP'} token=${token} refresh=${refresh} />`)}</ol></section>`
      : online && !offers?.length ? html`<p class="empty">Waiting for an order nearby. You have 30 seconds to answer each offer.</p>` : null}
  </div>`;
}

function Offer({ offer, token, id, refresh }) {
  const [now, setNow] = useState(Date.now());
  const { busy, error, run } = useAction();
  // Count down from what the phone first saw, so a wrong device clock cannot hide an offer.
  const total = 30, first = useRef(Math.min(total, Math.max(3, (Date.parse(offer.expires_at) - Date.now()) / 1000)) + Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 250); return () => clearInterval(t); }, []);
  const left = Math.max(0, first.current - now / 1000);
  const answer = (what) => run(async () => { try { await api(token, 'POST', `/api/riders/${id}/offers/${offer.offer_id}/${what}`); } finally { await refresh(); } });
  return html`<section class="offer" role="alert"><div class="row between"><h2>New order <span class="code">${code(offer.order_id)}</span></h2><span class="count num" aria-hidden="true">${Math.ceil(left)}s</span></div>
    <div class="timer"><i style=${`transform:scaleX(${left / total})`}></i></div>
    <p>${km(offer.distance_m)} to the kitchen, then ${km(metres(offer.pickup, offer.dropoff))} to the customer.${offer.batched ? ' Fits with the order you are collecting.' : ''}</p>
    <${Notice}>${error}</${Notice}>
    <div class="row"><button class="btn go" style="flex:2" disabled=${busy} onClick=${() => answer('accept')}>Accept</button><button class="btn" style="flex:1" disabled=${busy} onClick=${() => answer('reject')}>Decline</button></div></section>`;
}

function Stop({ stop, first, pos, ready, token, refresh }) {
  const { busy, error, run } = useAction();
  const pickup = stop.kind === 'pickup';
  const go = () => run(async () => { try { await api(token, 'POST', `/api/orders/${stop.order_id}/status`, { status: pickup ? 'PICKED_UP' : 'DELIVERED' }); } finally { await refresh(); } });
  const away = pos ? metres(pos, stop.at) : null;
  return html`<li class="stack tight"><div class="row between"><span><strong>${pickup ? 'Collect' : 'Deliver'} <span class="code">${code(stop.order_id)}</span></strong><br />
      <span class="muted small num">${away != null && away < 40 ? 'You are here' : `${away != null ? `${km(away)}, ` : ''}about ${mins(stop.arrives_in_seconds)} min`}</span></span>
      ${ready ? html`<button class="btn ${first ? 'go' : ''}" disabled=${busy} onClick=${go}>${pickup ? 'Picked up' : 'Delivered'}</button>` : null}</div><${Notice}>${error}</${Notice}></li>`;
}
