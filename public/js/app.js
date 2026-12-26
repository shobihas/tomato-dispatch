import { html, render, useState, useEffect, api, useAction, locate, Notice, Map } from './lib.js';
import { Customer } from './customer.js';
import { Kitchen } from './kitchen.js';
import { Rider } from './rider.js';
import { Ops } from './ops.js';

const ROLES = { customer: Customer, restaurant: Kitchen, rider: Rider, admin: Ops };
const NAMES = { customer: 'Customer', restaurant: 'Kitchen', rider: 'Rider', admin: 'Operations' };
const store = {
  get() { try { return JSON.parse(sessionStorage.tomatoDemo ?? localStorage.tomato ?? 'null'); } catch { return null; } },
  set(s) { delete sessionStorage.tomatoDemo; delete localStorage.tomato; if (s) (s.demo ? sessionStorage : localStorage)[s.demo ? 'tomatoDemo' : 'tomato'] = JSON.stringify(s); },
};

function App() {
  const [config, setConfig] = useState(null);
  const [session, setSession] = useState(store.get());
  const [expired, setExpired] = useState(false);
  const [failed, setFailed] = useState(null);
  const change = (s) => { store.set(s); setSession(s); setExpired(false); };
  useEffect(() => {
    api(null, 'GET', '/api/config').then(setConfig, (e) => setFailed(e.message));
    const out = () => { store.set(null); setSession(null); setExpired(true); };
    addEventListener('tomato:signed-out', out);
    return () => removeEventListener('tomato:signed-out', out);
  }, []);
  const View = session && ROLES[session.role];
  return html`<header class="top"><span class="brand"><i></i>Tomato</span><nav class="row"><a href="/docs">API docs</a>
      ${session ? html`<button onClick=${() => change(null)}>${session.demo ? 'Leave demo' : 'Sign out'}</button>` : null}</nav></header>
    <main>${!config ? html`<div class="single"><${Notice}>${failed}</${Notice}></div>` : session?.demo ? html`<${Demo} demo=${session} config=${config} />`
      : View ? html`<div class="single ${session.role === 'admin' || session.role === 'restaurant' ? 'wide' : ''}"><${View} session=${session} config=${config} /></div>`
      : html`<${Welcome} config=${config} onSession=${change} expired=${expired} />`}</main>`;
}

/* Different cities and a random offset, so that two people trying the demo do not get each other's riders. */
const CITIES = [[12.9716, 77.5946], [28.6139, 77.209], [17.385, 78.4867], [18.5204, 73.8567], [26.9124, 75.7873], [23.0225, 72.5714], [30.7333, 76.7794]];
async function startDemo() {
  const [lat, lng] = CITIES[Math.floor(Math.random() * CITIES.length)];
  const near = { lat: lat + (Math.random() - 0.5) * 0.06, lng: lng + (Math.random() - 0.5) * 0.06 };
  const a = await api(null, 'POST', '/api/eval/actors', { riders: 1, restaurants: 1, customers: 1, near });
  return { demo: true, start: { lat: near.lat + 0.008, lng: near.lng - 0.006 }, customer: a.customers[0], restaurant: a.restaurants[0], rider: a.riders[0] };
}

function Demo({ demo, config }) {
  const [lane, setLane] = useState('customer');
  const views = { customer: html`<${Customer} session=${demo.customer} config=${config} kitchen=${{ id: demo.restaurant.id, name: 'Demo Kitchen' }} />`,
    restaurant: html`<${Kitchen} session=${demo.restaurant} />`, rider: html`<${Rider} session=${demo.rider} start=${demo.start} />` };
  const hint = { customer: 'Order something', restaurant: 'Accept and cook it', rider: 'Rides by itself; you answer and tap' };
  return html`<div class="switch lanes" role="group" aria-label="Screen">${Object.keys(views).map((k) => html`<button aria-pressed=${lane === k} onClick=${() => setLane(k)}>${NAMES[k]}</button>`)}</div>
    <div class="demo">${Object.keys(views).map((k) => html`<section key=${k} class="lane ${lane === k ? 'shown' : ''}" aria-label=${NAMES[k]}><header><h2>${NAMES[k]}</h2><span class="muted small">${hint[k]}</span></header>${views[k]}</section>`)}</div>`;
}

function Welcome({ config, onSession, expired }) {
  const demo = useAction();
  return html`<div class="welcome"><div class="stack" style="gap:1.5rem"><h1>Dinner is ready. A rider is already on the way.</h1>
      <p class="lede">Tomato sends the nearest free rider the moment your food is cooked, and shows you every turn until it reaches your door.</p>
      ${config.demo ? html`<div class="stack tight" style="justify-items:start"><button class="btn go" disabled=${demo.busy} onClick=${() => demo.run(async () => onSession(await startDemo()))}>${demo.busy ? 'Opening demo' : 'Try the demo'}</button>
        <p class="muted small">Customer, kitchen and rider on one screen. No account needed.</p><${Notice}>${demo.error}</${Notice}></div>` : null}</div>
    <div class="stack">${expired ? html`<p class="notice" role="status">You were signed out. Please sign in again.</p>` : null}<${Account} onSession=${onSession} /></div></div>`;
}

function Account({ onSession }) {
  const [joining, setJoining] = useState(false);
  const [role, setRole] = useState('customer');
  const [place, setPlace] = useState(null);
  const [menu, setMenu] = useState([{ name: '', price: '' }]);
  const { busy, error, run } = useAction();
  const gps = useAction();
  const submit = (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    run(async () => {
      if (!joining) return onSession(await api(null, 'POST', '/api/auth/login', { email: f.email, password: f.password }));
      if (role !== 'rider' && !place) throw new Error(role === 'customer' ? 'Choose where we should deliver.' : 'Choose where your kitchen is.');
      const dishes = menu.filter((m) => m.name.trim() && Number(m.price) > 0).map((m) => ({ name: m.name.trim(), price: Number(m.price) }));
      if (role === 'restaurant' && !dishes.length) throw new Error('Add at least one dish with a price.');
      onSession(await api(null, 'POST', '/api/auth/register', { role, name: f.name, email: f.email, password: f.password, ...(role !== 'rider' && { location: place }), ...(role === 'restaurant' && { menu: dishes }) }));
    });
  };
  const setDish = (i, k, v) => setMenu((m) => m.map((d, j) => (j === i ? { ...d, [k]: v } : d)));
  return html`<form class="panel stack" onSubmit=${submit}>
    <div class="switch" role="group" aria-label="Account"><button type="button" aria-pressed=${!joining} onClick=${() => setJoining(false)}>Sign in</button><button type="button" aria-pressed=${joining} onClick=${() => setJoining(true)}>Create account</button></div>
    ${joining ? html`<label class="field">I am a<select value=${role} onChange=${(e) => setRole(e.target.value)}><option value="customer">Customer</option><option value="restaurant">Restaurant</option><option value="rider">Rider</option></select></label>
      <label class="field">${role === 'restaurant' ? 'Restaurant name' : 'Name'}<input name="name" required maxlength="100" autocomplete="name" /></label>` : null}
    <label class="field">Email<input name="email" type="email" required autocomplete="email" /></label>
    <label class="field">Password<input name="password" type="password" required minlength=${joining ? 8 : 1} autocomplete=${joining ? 'new-password' : 'current-password'} />${joining ? html`<span class="muted small" style="font-weight:400">At least 8 characters</span>` : null}</label>
    ${joining && role !== 'rider' ? html`<div class="stack tight"><div class="row between"><h3>${role === 'customer' ? 'Deliver to' : 'Kitchen location'}</h3><button type="button" class="btn" disabled=${gps.busy} onClick=${() => gps.run(async () => setPlace(await locate()))}>Use my location</button></div>
      <p class="muted small">${place ? 'Location set. Tap the map to move it.' : 'Or tap the map.'}</p><${Notice}>${gps.error}</${Notice}>
      <${Map} label="Choose a location" onPick=${setPlace} points=${place ? [{ key: 'p', kind: role === 'customer' ? 'home' : 'kitchen', label: 'Chosen place', ...place }] : []} /></div>` : null}
    ${joining && role === 'restaurant' ? html`<div class="stack tight"><h3>Menu</h3>${menu.map((d, i) => html`<div class="ask field" key=${i}><input style="flex:2" aria-label="Dish ${i + 1} name" placeholder="Dish" maxlength="100" value=${d.name} onInput=${(e) => setDish(i, 'name', e.target.value)} />
      <input style="flex:1" aria-label="Dish ${i + 1} price in rupees" placeholder="₹" type="number" min="1" max="100000" step="0.01" value=${d.price} onInput=${(e) => setDish(i, 'price', e.target.value)} /></div>`)}
      <button type="button" class="btn" onClick=${() => setMenu([...menu, { name: '', price: '' }])}>Add another dish</button></div>` : null}
    <${Notice}>${error}</${Notice}>
    <button class="btn go wide" disabled=${busy}>${joining ? 'Create account' : 'Sign in'}</button></form>`;
}

const root = document.getElementById('app');
root.replaceChildren(); // drop the loading text
render(html`<${App} />`, root);
