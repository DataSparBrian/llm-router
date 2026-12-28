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
  -- Until when the global ledger is known to have nothing left for this tenant and month (its
  -- last grant left 0), so a short reserve answers exhausted without asking it again (M6 plan
  -- Task 0b). Keyed by month, so it never carries into the next one.
  global_empty_until timestamptz,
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
  overage boolean NOT NULL DEFAULT false, -- held against the overage part of the lease
  actual bigint CHECK (actual >= 0),
  created_at timestamptz NOT NULL,
  hold_until timestamptz NOT NULL,
  settled_at timestamptz
);
-- The expiry sweep reads held reservations in hold order.
CREATE INDEX reservations_held ON ledger.reservations (hold_until) WHERE state = 'held';
-- Functions (Task 3). Each is one transaction. The *_at variants take the time and are for tests;
-- the service calls the variants without it, which pass now(). Only those are granted to app_role.

-- The month a moment belongs to: calendar month in UTC, from the database's clock (plan D8).
CREATE FUNCTION ledger.month_of(p_at timestamptz) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM') $$;

-- Reserve p_amount for p_key. Outcomes: reserved or overage (held; month is where it will settle),
-- short (shortfall: what the lease lacks; available: what it has left), conflict (the key exists
-- with another tenant or amount, or was cancelled). A repeat with the same tenant and amount
-- returns the existing reservation's outcome without holding more.
CREATE FUNCTION ledger.ledger_reserve_at(
  p_tenant text, p_key text, p_amount bigint, p_hold_ms integer, p_now timestamptz
) RETURNS TABLE (outcome text, month text, shortfall bigint, available bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
#variable_conflict use_column
DECLARE
  v_month text := ledger.month_of(p_now);
  v_existing ledger.reservations%ROWTYPE;
  v_overage boolean;
  v_available bigint;
BEGIN
  IF p_amount <= 0 OR p_hold_ms <= 0 THEN
    RAISE EXCEPTION 'amount and hold must be positive' USING ERRCODE = '22023';
  END IF;
  -- Claim the key first. A concurrent reserve with the same key waits here until the first
  -- commits, then sees its row; one that was rolled back (short) leaves the key free.
  INSERT INTO ledger.reservations AS r (key, tenant, month, amount, state, created_at, hold_until)
    VALUES (p_key, p_tenant, v_month, p_amount, 'held', p_now,
            p_now + make_interval(secs => p_hold_ms / 1000.0))
    ON CONFLICT (key) DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO v_existing FROM ledger.reservations r WHERE r.key = p_key;
    IF v_existing.tenant <> p_tenant OR v_existing.amount <> p_amount
       OR v_existing.state = 'cancelled' THEN
      RETURN QUERY SELECT 'conflict'::text, v_existing.month, 0::bigint, 0::bigint;
    ELSE
      RETURN QUERY SELECT CASE WHEN v_existing.overage THEN 'overage' ELSE 'reserved' END,
        v_existing.month, 0::bigint, 0::bigint;
    END IF;
    RETURN;
  END IF;

  INSERT INTO ledger.balances (tenant, month) VALUES (p_tenant, v_month)
    ON CONFLICT (tenant, month) DO NOTHING;
  UPDATE ledger.balances b SET held = b.held + p_amount
    WHERE b.tenant = p_tenant AND b.month = v_month AND b.held + b.spent + p_amount <= b.lease
    RETURNING b.overage INTO v_overage;
  IF FOUND THEN
    UPDATE ledger.reservations r SET overage = v_overage WHERE r.key = p_key;
    RETURN QUERY SELECT CASE WHEN v_overage THEN 'overage' ELSE 'reserved' END,
      v_month, 0::bigint, 0::bigint;
    RETURN;
  END IF;

  DELETE FROM ledger.reservations r WHERE r.key = p_key;
  -- What is left can be negative: a settle above its reservation, or a late one, records the
  -- actual in full. The shortfall covers that deficit too, so a grant of it is enough to retry.
  SELECT b.lease - b.held - b.spent INTO v_available
    FROM ledger.balances b WHERE b.tenant = p_tenant AND b.month = v_month;
  RETURN QUERY SELECT 'short'::text, v_month, p_amount - v_available, greatest(v_available, 0);
END;
$$;

CREATE FUNCTION ledger.ledger_reserve(
  p_tenant text, p_key text, p_amount bigint, p_hold_ms integer
) RETURNS TABLE (outcome text, month text, shortfall bigint, available bigint)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT * FROM ledger.ledger_reserve_at(p_tenant, p_key, p_amount, p_hold_ms, now()) $$;

-- Adopt a grant reply: the lease becomes the region's running total, never lower, so a lost or
-- repeated reply is harmless. Policy, the overage flag and what the global ledger had left come
-- only from a reply at least as new. A reply that left nothing marks the global ledger empty for
-- 5 seconds; one that left something clears the mark.
CREATE FUNCTION ledger.ledger_set_lease_at(
  p_tenant text, p_month text, p_region_total bigint, p_policy text, p_overage boolean,
  p_global_left bigint, p_now timestamptz
) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
  INSERT INTO ledger.balances AS b (tenant, month, lease, policy, overage, global_empty_until)
    VALUES (p_tenant, p_month, p_region_total, p_policy, p_overage,
            CASE WHEN p_global_left <= 0 THEN p_now + interval '5 seconds' END)
    ON CONFLICT (tenant, month) DO UPDATE SET
      lease = greatest(b.lease, excluded.lease),
      policy = CASE WHEN excluded.lease >= b.lease THEN excluded.policy ELSE b.policy END,
      overage = CASE WHEN excluded.lease >= b.lease THEN excluded.overage ELSE b.overage END,
      global_empty_until = CASE WHEN excluded.lease >= b.lease
        THEN excluded.global_empty_until ELSE b.global_empty_until END
$$;

CREATE FUNCTION ledger.ledger_set_lease(
  p_tenant text, p_month text, p_region_total bigint, p_policy text, p_overage boolean,
  p_global_left bigint
) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$
    SELECT ledger.ledger_set_lease_at(
      p_tenant, p_month, p_region_total, p_policy, p_overage, p_global_left, now())
  $$;

-- The lease's policy while the global ledger is known to have nothing left for the tenant and
-- month; NULL otherwise.
CREATE FUNCTION ledger.ledger_known_empty_at(p_tenant text, p_month text, p_now timestamptz)
  RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
  SELECT b.policy FROM ledger.balances b
    WHERE b.tenant = p_tenant AND b.month = p_month AND b.global_empty_until > p_now
$$;

CREATE FUNCTION ledger.ledger_known_empty(p_tenant text, p_month text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT ledger.ledger_known_empty_at(p_tenant, p_month, now()) $$;

-- Settle p_key at p_actual (0 cancels) into the month it was reserved in. Returns what is now
-- charged for it. A held reservation releases its hold and charges the actual, in full even above
-- the reservation (plan D6); a second settle changes nothing; an expired one has its full charge
-- replaced by the actual. An unseen key: a cancel leaves a tombstone (amount 0) so a late reserve
-- with that key is refused; a settle with a cost records the spend, so it is never lost.
-- Returns -1 when the key belongs to another tenant (nothing changes).
CREATE FUNCTION ledger.ledger_settle_at(
  p_tenant text, p_key text, p_actual bigint, p_now timestamptz
) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
#variable_conflict use_column
DECLARE
  v ledger.reservations%ROWTYPE;
  v_month text := ledger.month_of(p_now);
BEGIN
  IF p_actual < 0 THEN
    RAISE EXCEPTION 'actual must not be negative' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ledger.reservations AS r
      (key, tenant, month, amount, state, actual, created_at, hold_until, settled_at)
    VALUES (p_key, p_tenant, v_month, 0,
            CASE WHEN p_actual = 0 THEN 'cancelled' ELSE 'settled' END,
            p_actual, p_now, p_now, p_now)
    ON CONFLICT (key) DO NOTHING;
  IF FOUND THEN
    IF p_actual > 0 THEN
      INSERT INTO ledger.balances AS b (tenant, month, spent) VALUES (p_tenant, v_month, p_actual)
        ON CONFLICT (tenant, month) DO UPDATE SET spent = b.spent + excluded.spent;
    END IF;
    RETURN p_actual;
  END IF;

  SELECT * INTO v FROM ledger.reservations r WHERE r.key = p_key FOR UPDATE;
  IF v.tenant <> p_tenant THEN
    RETURN -1;
  END IF;
  IF v.state = 'held' THEN
    UPDATE ledger.balances b SET held = b.held - v.amount, spent = b.spent + p_actual
      WHERE b.tenant = v.tenant AND b.month = v.month;
    UPDATE ledger.reservations r
      SET state = CASE WHEN p_actual = 0 THEN 'cancelled' ELSE 'settled' END,
          actual = p_actual, settled_at = p_now
      WHERE r.key = p_key;
    RETURN p_actual;
  ELSIF v.state = 'expired' THEN
    UPDATE ledger.balances b SET spent = b.spent - v.actual + p_actual
      WHERE b.tenant = v.tenant AND b.month = v.month;
    UPDATE ledger.reservations r SET state = 'settled', actual = p_actual, settled_at = p_now
      WHERE r.key = p_key;
    RETURN p_actual;
  END IF;
  RETURN coalesce(v.actual, 0); -- already settled or cancelled: unchanged
END;
$$;

CREATE FUNCTION ledger.ledger_settle(p_tenant text, p_key text, p_actual bigint) RETURNS bigint
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT ledger.ledger_settle_at(p_tenant, p_key, p_actual, now()) $$;

-- The expiry sweep (plan D7): charges in full, in hold order, at most p_max_rows reservations
-- whose hold plus 60 s of grace has passed. Rows locked by a settle in progress are skipped.
CREATE FUNCTION ledger.ledger_expire_at(p_max_rows integer, p_now timestamptz) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
#variable_conflict use_column
DECLARE
  v_count integer;
BEGIN
  WITH due AS (
    SELECT r.key FROM ledger.reservations r
      WHERE r.state = 'held' AND r.hold_until + interval '60 seconds' < p_now
      ORDER BY r.hold_until
      LIMIT greatest(least(p_max_rows, 500), 0)
      FOR UPDATE SKIP LOCKED
  ), expired AS (
    UPDATE ledger.reservations r SET state = 'expired', actual = r.amount, settled_at = p_now
      FROM due WHERE r.key = due.key
      RETURNING r.tenant, r.month, r.amount
  ), totals AS (
    SELECT e.tenant, e.month, sum(e.amount)::bigint AS amount, count(*) AS n
      FROM expired e GROUP BY e.tenant, e.month
  ), moved AS (
    UPDATE ledger.balances b SET held = b.held - t.amount, spent = b.spent + t.amount
      FROM totals t WHERE b.tenant = t.tenant AND b.month = t.month
      RETURNING t.n
  )
  SELECT coalesce(sum(n), 0)::integer INTO v_count FROM moved;
  RETURN v_count;
END;
$$;

CREATE FUNCTION ledger.ledger_expire(p_max_rows integer) RETURNS integer
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT ledger.ledger_expire_at(p_max_rows, now()) $$;

-- A tenant's lease, holds and spend for a month (default: the current one).
CREATE FUNCTION ledger.ledger_spend(p_tenant text, p_month text)
  RETURNS TABLE (month text, granted bigint, held bigint, spent bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
  SELECT m.month, coalesce(b.lease, 0), coalesce(b.held, 0), coalesce(b.spent, 0)
    FROM (SELECT coalesce(p_month, ledger.month_of(now())) AS month) m
    LEFT JOIN ledger.balances b ON b.tenant = p_tenant AND b.month = m.month
$$;

GRANT EXECUTE ON FUNCTION
  ledger.ledger_reserve(text, text, bigint, integer),
  ledger.ledger_set_lease(text, text, bigint, text, boolean, bigint),
  ledger.ledger_known_empty(text, text),
  ledger.ledger_settle(text, text, bigint),
  ledger.ledger_expire(integer),
  ledger.ledger_spend(text, text)
TO :"app_role";
