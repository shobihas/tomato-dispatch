import { html, render, useState, useEffect, useRef, useCallback } from '/vendor/preact/standalone.module.js';
export { html, render, useState, useEffect, useRef, useCallback };

export async function api(token, method, path, body, headers = {}) {
  let res;
  try {
    res = await fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: {
      ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } });
  } catch {
    throw Object.assign(new Error('Cannot reach Tomato. Check your connection and try again.'), { code: 'NETWORK' });
  }
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && token) dispatchEvent(new CustomEvent('tomato:signed-out'));
    const d = json?.error?.details;
    const hint = Array.isArray(d) && d[0]?.field ? `: ${d[0].field} ${d[0].message}` : '';
    throw Object.assign(new Error((json?.error?.message ?? 'Something went wrong') + hint), { code: json?.error?.code, status: res.status });
  }
  return json;
}

/** Calls fn now and every ms after the last call finished. Returns [value, error, refresh]. */
export function usePoll(fn, ms, deps = []) {
  const [value, setValue] = useState(null);
  const [error, setError] = useState(null);
  const latest = useRef(fn);
  latest.current = fn;
  const alive = useRef(0);
  const refresh = useCallback(async () => {
    const run = alive.current;
    try {
      const v = await latest.current();
      if (run === alive.current) { setValue(v); setError(null); }
    } catch (e) { if (run === alive.current) setError(e.message); }
  }, []);
  useEffect(() => {
    const run = ++alive.current;
    let timer;
    const loop = async () => { await refresh(); if (run === alive.current) timer = setTimeout(loop, ms); };
    loop();
    return () => { alive.current++; clearTimeout(timer); };
  }, deps);
  return [value, error, refresh];
}

/** Wraps an async action with busy and error state. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const run = async (fn) => {
    setBusy(true); setError(null);
    try { return await fn(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

export const money = (n) => new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: n % 1 ? 2 : 0 }).format(n);
export const code = (id) => id.slice(0, 4).toUpperCase();
export const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
export const mins = (s) => Math.max(1, Math.round(s / 60));
export const km = (m) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);
export function metres(a, b) {
  const r = Math.PI / 180, x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r;
  return Math.hypot(x, y) * 6371000;
}
export const locate = () => new Promise((ok, no) => {
  if (!navigator.geolocation) return no(new Error('This browser cannot share a location. Pick a point on the map.'));
  navigator.geolocation.getCurrentPosition((p) => ok({ lat: p.coords.latitude, lng: p.coords.longitude }),
    () => no(new Error('Location is blocked. Pick a point on the map instead.')), { timeout: 10_000 });
});

export const Notice = ({ children }) => (children ? html`<p class="notice" role="alert">${children}</p>` : null);
export const STATUS = { PLACED: 'Placed', ACCEPTED: 'Cooking', READY: 'Ready', PICKED_UP: 'On the way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled' };

/** points: [{key, kind: 'kitchen'|'home'|'rider', lat, lng, label}]. Riders glide between updates. */
export function Map({ points, onPick, label }) {
  const el = useRef(), map = useRef(), pins = useRef({}), pick = useRef(onPick);
  pick.current = onPick;
  useEffect(() => {
    const m = (map.current = L.map(el.current, { attributionControl: true, scrollWheelZoom: false }).setView([12.9716, 77.5946], 13));
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(m);
    m.on('click', (e) => pick.current?.({ lat: e.latlng.lat, lng: e.latlng.lng }));
    const watch = new ResizeObserver(() => m.invalidateSize());
    watch.observe(el.current);
    return () => { watch.disconnect(); Object.values(pins.current).forEach((p) => cancelAnimationFrame(p.frame)); m.remove(); };
  }, []);
  const live = points.filter((p) => p && p.lat != null);
  useEffect(() => {
    const keep = new Set(live.map((p) => p.key));
    for (const k of Object.keys(pins.current)) if (!keep.has(k)) { cancelAnimationFrame(pins.current[k].frame); pins.current[k].marker.remove(); delete pins.current[k]; }
    for (const p of live) {
      const old = pins.current[p.key];
      if (!old) {
        const icon = L.divIcon({ className: '', iconSize: [30, 30], html: `<div class="pin ${p.kind}">${p.kind === 'kitchen' ? 'K' : p.kind === 'home' ? 'H' : ''}</div>` });
        pins.current[p.key] = { marker: L.marker([p.lat, p.lng], { icon, title: p.label, alt: p.label, keyboard: false, zIndexOffset: p.kind === 'rider' ? 500 : 0 }).addTo(map.current) };
        continue;
      }
      cancelAnimationFrame(old.frame);
      const from = old.marker.getLatLng(), start = performance.now(), ms = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : 1500;
      if (from.lat === p.lat && from.lng === p.lng) continue;
      const step = (now) => {
        const k = Math.min(1, (now - start) / ms);
        old.marker.setLatLng([from.lat + (p.lat - from.lat) * k, from.lng + (p.lng - from.lng) * k]);
        if (k < 1) old.frame = requestAnimationFrame(step);
      };
      old.frame = requestAnimationFrame(step);
    }
  }, [JSON.stringify(live)]);
  // Reframe when pins appear or fixed ones move, not on every rider step.
  const frame = JSON.stringify(live.map((p) => (p.kind === 'rider' ? p.key : [p.key, p.lat, p.lng])));
  useEffect(() => {
    if (live.length > 1) map.current.fitBounds(live.map((p) => [p.lat, p.lng]), { padding: [36, 36], maxZoom: 16 });
    else if (live.length === 1) map.current.setView([live[0].lat, live[0].lng], 14);
  }, [frame]);
  return html`<div class="map" ref=${el} role="region" aria-label=${label ?? 'Map'}></div>`;
}
