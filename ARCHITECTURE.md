# Architecture

One Node process runs four modules: the order API, the dispatch workers, location ingestion and the live-tracking gateway. All shared state is in Postgres and Redis, so several copies can run at once. The [README](README.md) covers setup and the API.

```mermaid
flowchart LR
  C[Customer] & K[Restaurant] & R[Rider] -->|HTTP| API[Order API]
  P[Payment provider] -->|signed webhook| API
  API -->|order + job, one transaction| PG[(Postgres)]
  R -->|pings| LOC[Location ingestion] --> RD[(Redis)]
  W[Dispatch workers] -->|claim jobs, write offers| PG
  W -->|nearest riders| RD
  API & LOC & W -->|publish| RD
  RD -->|pub/sub| T[Tracking gateway] -->|SSE| C
```

## Where data lives

| Store | Holds | If it is lost |
|---|---|---|
| Postgres | Users, menus, orders, offers, rider load, payment events, job queue | It is the source of truth, so it needs backups |
| Redis | Rider positions, last-seen times, pub/sub, rate-limit counters | Riders' next pings rebuild positions; no order is lost |

## Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : "places"
  restaurants ||--o{ menu_items : "sells"
  restaurants ||--o{ orders : "cooks"
  riders |o--o{ orders : "carries"
  orders ||--o{ offers : "is offered as"
  riders ||--o{ offers : "receives"
  orders ||--o{ order_events : "logs"
  orders |o--o{ payment_events : "paid by"
  riders {
    int capacity
    int load "carried orders + pending offers"
  }
  orders {
    text status
    text payment_status
    int total_minor "paise"
    text idempotency_key "unique per customer"
  }
  offers {
    text status "one live offer per order"
    timestamptz expires_at
  }
  payment_events {
    text id PK "provider's event id"
  }
  jobs {
    text type "dispatch or expire_offer"
    uuid ref_id "order or offer id"
    timestamptz run_at
  }
```

Money is stored in whole paise to avoid rounding errors. `jobs` has no foreign key because `ref_id` points to an order or an offer. The full schema is in [src/schema.sql](src/schema.sql).

## Life of an order

```mermaid
sequenceDiagram
  participant K as Restaurant
  participant A as API
  participant DB as Postgres
  participant W as Worker
  participant R as Rider
  K->>A: status READY
  A->>DB: set READY + insert dispatch job (one transaction)
  A-->>K: 200, without waiting for dispatch
  W->>DB: claim job, lock order
  W->>W: nearest online riders with a free slot (Redis)
  W->>DB: take a slot, insert offer + expiry job in 30 s
  R->>A: accept
  A->>DB: lock order, check expires_at, assign rider
  Note over W,DB: No answer in 30 s: expiry job frees the slot and dispatches again
```

## Key decisions and trade-offs

**The queue is a Postgres table.** The job commits with the `READY` status, so an order cannot become ready without being dispatched. Workers claim jobs with `FOR UPDATE SKIP LOCKED`, and a crash rolls the job back into the queue. A separate broker would need an outbox to give the same guarantee. The cost is extra load on Postgres, which is small at 50,000 orders a day (under one a second on average).

**The database enforces the dispatch rules.** The code locks the order row before changing its offers. Behind that:

- `offers_one_live_per_order`, a partial unique index, refuses a second live offer for an order.
- `UPDATE riders SET load = load + 1 ... WHERE load < capacity` takes a slot atomically, and a `CHECK` constraint backs it up.

**A pending offer uses a slot.** A rider never holds more offers than they can carry. The cost is that an ignored offer blocks that slot for up to 30 seconds.

**One offer at a time per order.** This keeps the rule simple and gives the nearest rider first refusal. Offering to several riders at once would assign faster but make most of them lose the race.

**The database clock decides timeouts.** A late accept gets `409 OFFER_EXPIRED` whether or not the expiry job has run yet, and the order moves on.

**Pings never touch Postgres.** Each one overwrites the rider's position in Redis. Location history is not kept.

**Tracking uses SSE.** Updates go only from server to customer, and browsers reconnect by themselves. Redis pub/sub carries events between copies of the app. Every message holds the full state, so a missed one is corrected by the next.

**Support answers come from tools.** Order facts come from two read tools that run with the caller's own access. A check rejects an answer that names a stage the order has not reached or a number the tools did not return. Without an AI key, rules answer from the same tools.

## Failure cases

| What happens | Result |
|---|---|
| Worker crashes mid-dispatch | Transaction rolls back; another worker takes the job |
| Two workers pick the same order | The second waits for the row lock, sees the live offer and stops |
| Accept and expiry collide | The order lock lets only one win |
| Webhook is replayed | Event id already stored: 200 with `duplicate: true`, no effect |
| Order request is retried | The idempotency key returns the first order |
| Rider goes silent for 60 s | No new offers |
| Nobody is free | The order retries every 1 to 4 seconds |
| A Redis wake-up is lost | Workers also poll every 500 ms |

## Scaling

1. Run more copies of the app. The workers share the queue safely.
2. Move the workers to their own service if dispatch and API load compete.
3. Split Redis location keys by city, then Postgres by city. An order, its restaurant and its rider are normally all in one city.

## Next steps

- Reassign an order when its rider goes offline before pickup. Today it is only flagged for ops.
- Use road routes and traffic for ETAs instead of straight-line distance.
- Send refunds. Today they are only marked as pending.
