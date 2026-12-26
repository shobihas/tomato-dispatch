export interface Point { lat: number; lng: number }

/** Great-circle distance in metres. */
export function distanceM(a: Point, b: Point): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const SPEED_MPS = 25 / 3.6; // average scooter speed in city traffic
const ROAD_FACTOR = 1.3; // streets are longer than straight lines
export const STOP_SECONDS = 60; // handover time at each stop

export const travelSeconds = (a: Point, b: Point) => (distanceM(a, b) * ROAD_FACTOR) / SPEED_MPS;

export interface RouteOrder { id: string; pickedUp: boolean; pickup: Point; drop: Point }
export interface Stop { order_id: string; kind: 'pickup' | 'dropoff'; at: Point; arrives_in_seconds: number }

/**
 * Orders a rider's stops nearest-first, never dropping food before collecting it, and gives an
 * arrival time for each. With two batched orders the second customer's ETA includes the first drop.
 */
export function planRoute(from: Point, orders: RouteOrder[]): Stop[] {
  const open = orders.map((o) => ({ order: o, pickedUp: o.pickedUp }));
  const stops: Stop[] = [];
  let here = from;
  let clock = 0;
  while (open.length) {
    let best = 0;
    let bestTime = Infinity;
    open.forEach((s, i) => {
      const time = travelSeconds(here, s.pickedUp ? s.order.drop : s.order.pickup);
      // On a tie collect first, so a shared pickup is done in one visit.
      if (time < bestTime || (time === bestTime && !s.pickedUp)) { best = i; bestTime = time; }
    });
    const s = open[best];
    const at = s.pickedUp ? s.order.drop : s.order.pickup;
    clock += bestTime;
    stops.push({ order_id: s.order.id, kind: s.pickedUp ? 'dropoff' : 'pickup', at, arrives_in_seconds: Math.round(clock) });
    // Collecting a second bag at the same counter costs no extra stop.
    const sameCounter = stops.length > 1 && !s.pickedUp && stops.at(-2)!.kind === 'pickup' && bestTime < 5;
    if (!sameCounter) clock += STOP_SECONDS;
    here = at;
    if (s.pickedUp) open.splice(best, 1);
    else s.pickedUp = true;
  }
  return stops;
}
