import type { ServerResponse } from 'node:http';
import type { Ctx } from './context.ts';
import type { Row } from './db.ts';
import { orderChannel, riderChannel, type BusEvent } from './events.ts';
import type { Point, RouteOrder } from './geo.ts';
import { activeRoute, etaSeconds, formatLive } from './orders.ts';

const HEARTBEAT_MS = 10_000;
const FINISHED = ['DELIVERED', 'CANCELLED'];

/**
 * One customer's live view of an order. Every message carries the whole state, so a client that
 * missed some needs nothing else. Location events come straight from Redis; Postgres is read only
 * when the order or the rider's route changes.
 */
export async function streamOrder(ctx: Ctx, order: Row, res: ServerResponse, streams: Set<() => void>) {
  let rider: (Point & { at: number; online: boolean }) | null = null;
  let route: RouteOrder[] = [];
  let watchedRider: string | null = null;
  let closed = false;
  let seq = 0;
  let queue: Promise<unknown> = Promise.resolve(); // reloads run one at a time, in order
  const cleanups: (() => void)[] = [];
  let leaveRider: (() => void) | undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    streams.delete(close);
    clearInterval(timer);
    leaveRider?.();
    cleanups.forEach((fn) => fn());
    res.end();
  };
  const send = (type: 'snapshot' | 'status' | 'location' | 'eta') => {
    if (closed) return;
    // A client too slow to read its stream is dropped; it reconnects and gets a fresh snapshot.
    if (res.writableLength > 1_000_000) return void res.destroy();
    res.write(`id: ${++seq}\ndata: ${JSON.stringify({
      type, order_id: order.id, status: order.status, payment_status: order.payment_status, rider_id: order.rider_id,
      ...formatLive(etaSeconds(order, route, rider), rider), at: new Date().toISOString(),
    })}\n\n`);
  };

  const reload = async () => {
    const { rows: [fresh] } = await ctx.db.query('SELECT * FROM orders WHERE id = $1', [order.id]);
    order = fresh;
    const wanted = FINISHED.includes(order.status) ? null : (order.rider_id as string | null);
    if (wanted !== watchedRider) {
      leaveRider?.();
      leaveRider = undefined;
      watchedRider = wanted;
      rider = null;
      if (wanted) {
        const leave = await ctx.events.subscribe(riderChannel(wanted), onEvent);
        if (closed) return leave();
        leaveRider = leave;
      }
    }
    if (wanted) {
      const pos = await ctx.locations.position(wanted);
      if (pos && (!rider || pos.at >= rider.at)) rider = pos;
      route = await activeRoute(ctx.db, wanted);
    }
  };
  const enqueueReload = (type: 'snapshot' | 'status' | 'eta') => {
    queue = queue.then(async () => {
      if (closed) return;
      await reload();
      send(type);
      if (FINISHED.includes(order.status)) close();
    }).catch((err) => { ctx.log.warn({ err }, 'tracking stream failed'); close(); });
    return queue;
  };
  const onEvent = (e: BusEvent) => {
    if (e.type === 'status') void enqueueReload('status');
    else if (e.type === 'route') void enqueueReload('eta');
    else if (!closed && watchedRider) {
      rider = { lat: e.lat, lng: e.lng, at: e.at, online: true };
      send('location');
    }
  };
  const timer = setInterval(() => {
    if (rider) rider.online = rider.at > Date.now() - ctx.cfg.riderOfflineSec * 1000;
    send('eta');
  }, HEARTBEAT_MS);

  streams.add(close); // lets a shutdown end open streams
  res.on('close', close);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': '*',
  });
  res.write('retry: 2000\n\n');
  // Subscribe before the first read, so a change in between is seen by one or the other.
  const leaveOrder = await ctx.events.subscribe(orderChannel(order.id), onEvent);
  if (closed) return leaveOrder();
  cleanups.push(leaveOrder);
  await enqueueReload('snapshot');
}
