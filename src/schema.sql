-- Applied on boot under an advisory lock; every statement is idempotent.
CREATE TABLE IF NOT EXISTS users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id           uuid PRIMARY KEY REFERENCES users(id),
  prep_seconds integer NOT NULL DEFAULT 900
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  name          text NOT NULL,
  price_minor   integer NOT NULL CHECK (price_minor > 0),
  UNIQUE (restaurant_id, name)
);

-- load = orders being carried + offers awaiting an answer.
-- The CHECK makes "more than capacity" impossible to commit, whatever the code does.
CREATE TABLE IF NOT EXISTS riders (
  id       uuid PRIMARY KEY REFERENCES users(id),
  capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 10),
  load     integer NOT NULL DEFAULT 0,
  CONSTRAINT rider_load_within_capacity CHECK (load >= 0 AND load <= capacity)
);

CREATE TABLE IF NOT EXISTS orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id     uuid NOT NULL REFERENCES users(id),
  restaurant_id   uuid NOT NULL REFERENCES restaurants(id),
  rider_id        uuid REFERENCES riders(id),
  status          text NOT NULL DEFAULT 'PLACED'
                  CHECK (status IN ('PLACED','ACCEPTED','READY','PICKED_UP','DELIVERED','CANCELLED')),
  payment_status  text NOT NULL DEFAULT 'PENDING'
                  CHECK (payment_status IN ('PENDING','PAID','FAILED','REFUND_PENDING')),
  items           jsonb NOT NULL,
  total_minor     integer NOT NULL CHECK (total_minor > 0),
  pickup_lat      double precision NOT NULL,
  pickup_lng      double precision NOT NULL,
  drop_lat        double precision NOT NULL,
  drop_lng        double precision NOT NULL,
  idempotency_key text NOT NULL,
  request_hash    text NOT NULL,
  prep_seconds    integer NOT NULL,
  dispatch_attempts integer NOT NULL DEFAULT 0,
  promised_at     timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  paid_at         timestamptz,
  accepted_at     timestamptz,
  ready_at        timestamptz,
  assigned_at     timestamptz,
  picked_up_at    timestamptz,
  delivered_at    timestamptz,
  cancelled_at    timestamptz,
  UNIQUE (customer_id, idempotency_key),
  CONSTRAINT carried_orders_have_a_rider CHECK (status NOT IN ('PICKED_UP','DELIVERED') OR rider_id IS NOT NULL),
  CONSTRAINT accepted_orders_are_paid CHECK (status IN ('PLACED','CANCELLED') OR payment_status = 'PAID')
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders (customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_restaurant ON orders (restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_rider_active ON orders (rider_id) WHERE status IN ('READY','PICKED_UP');
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_promised ON orders (promised_at);

CREATE TABLE IF NOT EXISTS offers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   uuid NOT NULL REFERENCES orders(id),
  rider_id   uuid NOT NULL REFERENCES riders(id),
  status     text NOT NULL DEFAULT 'PENDING'
             CHECK (status IN ('PENDING','ACCEPTED','EXPIRED','REJECTED','CANCELLED')),
  distance_m integer NOT NULL,
  batched    boolean NOT NULL DEFAULT false,
  surge      boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ended_at   timestamptz
);
-- At most one live offer per order: the database itself refuses a second rider.
CREATE UNIQUE INDEX IF NOT EXISTS offers_one_live_per_order ON offers (order_id) WHERE status IN ('PENDING','ACCEPTED');
CREATE INDEX IF NOT EXISTS offers_rider_pending ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS offers_order ON offers (order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid,
  actor_role  text NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order ON order_events (order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id           text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid,
  amount_minor integer,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- Durable queue. Jobs are inserted in the same transaction as the state change that needs them.
CREATE TABLE IF NOT EXISTS jobs (
  id       bigserial PRIMARY KEY,
  type     text NOT NULL,
  ref_id   uuid NOT NULL,
  run_at   timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs (run_at, id);
