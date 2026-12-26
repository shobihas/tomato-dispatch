import type { Redis } from 'ioredis';

export type BusEvent =
  | { type: 'status' } // the order changed; subscribers re-read it
  | { type: 'route' } // the rider's set of stops changed
  | { type: 'location'; lat: number; lng: number; at: number };
type Listener = (e: BusEvent) => void;

export const orderChannel = (id: string) => `order:${id}`;
export const riderChannel = (id: string) => `rider:${id}`;
const WAKE = 'jobs:wake';

/** Redis pub/sub, so a ping handled by one instance reaches a customer connected to another. */
export class EventBus {
  private redis: Redis;
  private sub: Redis;
  private listeners = new Map<string, Set<Listener>>();
  private wakeListeners = new Set<() => void>();

  constructor(redis: Redis, sub: Redis) {
    this.redis = redis;
    this.sub = sub;
    sub.on('message', (channel: string, raw: string) => {
      if (channel === WAKE) return this.wakeListeners.forEach((fn) => fn());
      const event = JSON.parse(raw) as BusEvent;
      this.listeners.get(channel)?.forEach((fn) => fn(event));
    });
  }

  publish(channel: string, event: BusEvent) {
    return this.redis.publish(channel, JSON.stringify(event)).catch(() => {});
  }

  async subscribe(channel: string, fn: Listener): Promise<() => void> {
    let set = this.listeners.get(channel);
    if (!set) this.listeners.set(channel, (set = new Set()));
    set.add(fn);
    await this.sub.subscribe(channel);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.listeners.get(channel) === set) {
        this.listeners.delete(channel);
        this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  /** Tell workers a job is due now. Only an optimisation: they also poll. */
  wakeWorkers() {
    return this.redis.publish(WAKE, '').catch(() => {});
  }
  async onWake(fn: () => void) {
    this.wakeListeners.add(fn);
    await this.sub.subscribe(WAKE);
  }

  close() {
    this.sub.disconnect();
  }
}
