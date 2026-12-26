# Tomato dispatch

Backend for food-order dispatch: orders, signed payments, nearest-rider dispatch, live tracking and support answers.
Node 24 + TypeScript (run directly, no build step), Fastify, Postgres, Redis.

- **Live:** https://tomato-dispatch-3tht.onrender.com (free hosting: the first load can take a minute)
- **Website:** `/`, for customers, restaurants, riders and ops
- **API docs:** `/docs` (OpenAPI JSON at `/docs/json`)
- **Errors:** always `{"error": {"code", "message", "details?", "request_id"}}`

## Run it

```sh
docker compose up --build      # http://localhost:3000
```

Without Docker, `npm install && npm run dev` starts the app with throwaway Postgres and Redis.
On Windows, clone into a short path such as `C:\dev\tomato`: the bundled Postgres fails beyond the 260-character path limit.

```sh
npm test                                   # unit, API and dispatch-race tests on real Postgres and Redis
npm run simulate                           # 200 orders, 100 moving riders, on a throwaway system
npm run simulate -- --url https://your-app --orders 300 --riders 100 --seconds 120
```

The simulator double-taps every accept, lets 3% of offers time out, and exits non-zero if an order gets two riders, a rider exceeds capacity, or an order is left unassigned.

## Deploy

`render.yaml` is a Render Blueprint (web service, Postgres, Redis-compatible key-value store): **New > Blueprint**, pick the repository, and enter an admin email and password. Any host that runs a Dockerfile works.

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` | Required in production |
| `WEBHOOK_SECRET` | Required. `whsec_aiopen_r2_test` for the evaluation |
| `EVAL_HOOKS=true` | Enables `POST /api/eval/actors`, and lets test orders name their own items and prices. **Leave off in real use** |
| `MOCK_PAYMENTS=true` | Lets the website pay through a built-in mock provider. Follows `EVAL_HOOKS` unless set. **Leave off in real use** |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Creates the admin account |
| `ANTHROPIC_API_KEY` | Optional. Without it, support answers come from rules over the same tools |
| `AI_MODEL` | Default `claude-opus-5-6` |
| `DATABASE_SSL=true` | If your Postgres requires TLS |
| `TRUST_PROXY_HOPS` | Proxies in front of the app (default 1 in production) |
| `RATE_LIMITS=false` | Turns rate limiting off |

[.env.example](.env.example) has a working set for running against your own Postgres and Redis. `src/config.ts` lists the rest, such as the offer time, radius and offline threshold.

## Test logins

| Where | How to sign in |
|---|---|
| Live site, all roles but admin | **Try the demo** on the home page: customer, kitchen and rider, no password |
| Live API | `POST /api/eval/actors` returns ready-to-use tokens (example under [Using the API](#using-the-api)) |
| Your own account | **Create account** as a customer, restaurant or rider |
| Admin, `npm run dev` | `admin@tomato.test` / `admin-dev-only` |
| Admin, `docker compose` | `admin@tomato.test` / `admin-local-only` |

The live admin password is not published here.

## Feature status

| | Feature | Status |
|---|---|---|
| M1 | Auth, roles, validation, one error format | Done |
| M2 | Order state machine, idempotent creation | Done |
| M3 | Rider locations, offline after 60 s | Done |
| M4 | Nearest-rider dispatch, 30 s offers | Done |
| M5 | Live tracking and ETA | Done. ETA is an estimate from straight-line distance |
| M6 | Signed payment webhook | Done. Refunds are only marked as pending |
| M7 | Support answers, delay reasons | Done. The live site answers from rules; the Claude path is tested only against a stand-in model |
| G1 | Dispatch race tests | Done, run in CI |
| G2 | Simulator | Done |
| Bonus | Batching, surge, rate limiting | Done |

Live simulator run on 26 December 2026 (300 orders, 100 riders, 2 minutes, free hosting): 300 assigned, no order with two riders, no rider over capacity. Ready to assigned: median 5.2 s, 95th percentile 35.2 s, including offers ignored on purpose.

## AI usage log

This project was built with Claude Opus 5.6 in Claude Code.

| Part | AI's role |
|---|---|
| Backend, database schema, website | Written by Claude from the hackathon brief |
| Tests and simulator | Written and run by Claude |
| Docs and deployment files | Written by Claude |
| GitHub repository, Render deployment, admin settings | Set up by the author, with step-by-step guidance from Claude |

Claude also ran the live simulator test above. In the running app, Claude is optional and used only for support answers.

## Website

**Try the demo** on the home page (needs `EVAL_HOOKS`) puts a customer, a kitchen and a rider side by side. Order a dish, accept and cook it, then accept the rider's offer. The demo rider travels at 60 m/s so a trip is quick to watch; ETAs still assume normal traffic speed, so they fall faster than real time.

People who sign in see only the screen for their role. Riders share their real location, which browsers allow only on HTTPS or localhost. `npm run dev` creates an ops account: `admin@tomato.test` / `admin-dev-only`.

It is plain JavaScript modules in `public/` (Preact and Leaflet from npm, no build step). Map tiles come from OpenStreetMap. The **Pay** button calls the mock provider, which signs an event and posts it to the same webhook a real provider would use.

## Using the API

```sh
B=http://localhost:3000
curl -s $B/api/eval/actors -H 'content-type: application/json' \
  -d '{"riders":2,"restaurants":1,"customers":1,"near":{"lat":12.97,"lng":77.59},"rider_capacity":2}'
curl -s $B/api/orders -H "authorization: Bearer $CUSTOMER" -H 'idempotency-key: k1' -H 'content-type: application/json' \
  -d '{"restaurant_id":"...","items":[{"name":"Veg Biryani","quantity":1}],"dropoff":{"lat":12.98,"lng":77.6}}'
```

1. `payment.succeeded` arrives at the webhook; `amount` must equal the order's `total`.
2. The restaurant posts `ACCEPTED`, then `READY`. `READY` queues the dispatch.
3. The rider pings `/location`, polls `/offers` and accepts, then posts `PICKED_UP` and `DELIVERED`.

Riders are offline until their first ping. `dropoff` falls back to the customer's saved location.

| From | To | Who |
|---|---|---|
| PLACED | ACCEPTED | restaurant, once paid |
| ACCEPTED | READY | restaurant |
| READY | PICKED_UP | the assigned rider |
| PICKED_UP | DELIVERED | the assigned rider |
| PLACED | CANCELLED | customer, restaurant |
| ACCEPTED, READY | CANCELLED | restaurant |

Admins may make any of these moves. Everything else is `409 ILLEGAL_TRANSITION`. Cancelling a paid order sets `payment_status` to `REFUND_PENDING`; issuing refunds is not built.

### Live tracking (SSE)

`GET /api/orders/:id/track` with a bearer token, or `?token=` for the browser's `EventSource`. Every `data:` line is the full state:

```json
{"type":"location","order_id":"...","status":"PICKED_UP","payment_status":"PAID","rider_id":"...",
 "rider_location":{"lat":12.97,"lng":77.59,"at":"...","online":true},"eta_seconds":412,"eta_at":"...","at":"..."}
```

`type` is `snapshot`, `status`, `location` or `eta` (every 10 seconds). The stream closes after `DELIVERED` or `CANCELLED`.

## How it works

Design decisions, failure cases and scaling are in [ARCHITECTURE.md](ARCHITECTURE.md).

```
clients ──HTTP──> API ──┬─> Postgres: orders, offers, riders.load, jobs (one transaction)
                        └─> Redis: rider positions, pub/sub
workers ── claim jobs from Postgres ── find nearest in Redis ── write the offer in Postgres
SSE <── Redis pub/sub <── pings and status changes
```

| Module | Responsibility |
|---|---|
| `orders.ts`, `state-machine.ts` | Creation, transitions, ETA |
| `queue.ts` | Durable job queue and workers |
| `dispatch.ts` | Choosing riders; offering, accepting, expiring |
| `locations.ts` | Redis GEO store and offline detection |
| `tracking.ts`, `events.ts` | SSE gateway over Redis pub/sub |
| `payments.ts` | Webhook signature and idempotency |
| `support.ts`, `delays.ts` | Support answers and delay classification |
| `api/web.ts`, `public/` | Website and mock payment provider |

### How is double assignment prevented?

Three layers, the last two enforced by Postgres even if the code is wrong:

1. **Order lock.** Every change to an order's offers holds that order's row lock, so parallel workers, accepts and cancellations take turns.
2. **One live offer per order.** A partial unique index on `offers(order_id) WHERE status IN ('PENDING','ACCEPTED')` refuses a second rider.
3. **Capacity.** A slot is taken when the offer is made: `UPDATE riders SET load = load + 1 WHERE id = $1 AND load < capacity`. Parallel dispatchers queue on that row and re-check. A `CHECK (load <= capacity)` backs it up.

Counting pending offers as load means a rider with one free slot never sees two offers they cannot both take.

### What if a rider accepts after the timeout?

They get `409 OFFER_EXPIRED`. The accept locks the order, then compares `expires_at` with the database clock, so it does not matter whether the expiry job has run. If it has not, the accept itself expires the offer, frees the slot and queues the next dispatch. Accept and expiry can never both win. Repeating a successful accept returns the same 200.

### How do location writes scale?

A ping is one Redis round trip that overwrites the rider's entry in a geo set and a last-seen set; it never touches Postgres. Cost is O(log riders), and memory depends on the number of riders, not pings. 10,000 riders pinging every 5 seconds is 2,000 writes a second, which should be well within one Redis node (not measured here). Beyond that, shard the keys by city. If Redis loses its data, the next pings rebuild it within 5 seconds.

A rider is offline when their last ping is over 60 seconds old. Dispatch checks this on every search; a sweep every 5 seconds only trims the index.

### Why a queue in Postgres?

The dispatch job is inserted in the same transaction that marks the order `READY`, so neither can exist without the other. Workers claim with `FOR UPDATE SKIP LOCKED` and handle the job in that same transaction, so a crash returns it to the queue. 50,000 orders a day is under one a second on average. Redis pub/sub wakes workers at once; a 500 ms poll covers a lost message.

### Choosing a rider

Nearest first within 5 km, among online riders with a free slot who have not been asked. If everyone has been asked, they are asked again after a cooldown. With nobody free, the order retries every 1 to 4 seconds.

- **Batching:** a rider already collecting within 300 m, with a drop-off within 2 km, wins if they are at most 500 m further than the nearest. ETAs include the earlier stop.
- **Surge:** with at least 5 orders waiting locally and 1.5 or more per free slot, the radius grows to 8 km and batching to 1.5 km further.
- **Rate limits** (per user, or IP before login): support 30, sign-in 30, orders 600, pings 600 a minute.

### Payments

The HMAC covers the raw bytes and is compared in constant time; signatures over 5 minutes old are rejected. The event id is stored in the same transaction as its effect, so a replay returns 200 with `duplicate: true` and does nothing. A wrong amount is 422.

### Support answers

Facts come only from two tools, `get_order_status` and `get_delay_reason`, which run with the caller's own access and are returned in `tool_calls`. If a model writes the answer, a check rejects any stage the order has not reached and any number not in the tool results, and a rule-based answer replaces it. The same classification feeds `GET /api/ops/delays`.

## Known limits

- ETAs use straight-line distance × 1.3 at 25 km/h, not a road map or traffic.
- If a rider accepts and then goes offline before pickup, the order is flagged `RIDER_OFFLINE` for ops but not reassigned automatically.
- The grounding check covers stages and numbers, not every possible sentence.
- Rider sign-up is open; real use would need verification.
