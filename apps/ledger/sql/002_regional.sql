-- Regional ledger (ADR 0019, M4 plan D7 and D8). Functions: Task 3.
\set ON_ERROR_STOP on
SET ROLE ledger_owner;

-- One row per tenant and month. lease: everything the global ledger has granted this region for
-- the month (set from each grant reply, never lowered). held: open reservations. spent: settled
-- and expired charges. Invariant: held + spent <= lease, except that a settle above its
-- reservation records the actual in full (plan D6).
CREATE TABLE ledger.balances (
  tenant text NOT NULL,
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  lease bigint NOT NULL DEFAULT 0 CHECK (lease >= 0),
  held bigint NOT NULL DEFAULT 0 CHECK (held >= 0),
  spent bigint NOT NULL DEFAULT 0 CHECK (spent >= 0),
  policy text NOT NULL DEFAULT 'stop' CHECK (policy IN ('stop', 'downgrade', 'overage')),
  overage boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant, month)
);

-- One row per reservation key (a router-generated UUID, stored as text: docs/results/m4-spike.md).
-- A cancel for a key never reserved leaves a 'cancelled' row with amount 0 (a tombstone), so a
-- reserve that arrives after its cancel is refused.
CREATE TABLE ledger.reservations (
  key text PRIMARY KEY
    CHECK (key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant text NOT NULL,
  month text NOT NULL,
  amount bigint NOT NULL CHECK (amount >= 0),
  state text NOT NULL CHECK (state IN ('held', 'settled', 'expired', 'cancelled')),
  actual bigint CHECK (actual >= 0),
  created_at timestamptz NOT NULL,
  hold_until timestamptz NOT NULL,
  settled_at timestamptz
);
-- The expiry sweep reads held reservations in hold order.
CREATE INDEX reservations_held ON ledger.reservations (hold_until) WHERE state = 'held';
