-- Global ledger (ADR 0019, M4 plan D3 and D8). Functions: Task 3.
\set ON_ERROR_STOP on
SET ROLE ledger_owner;

-- A tenant's monthly allowance and exhaustion policy, set through the admin endpoint.
CREATE TABLE ledger.budgets (
  tenant text PRIMARY KEY,
  allowance bigint NOT NULL CHECK (allowance >= 0),
  policy text NOT NULL CHECK (policy IN ('stop', 'downgrade', 'overage')),
  overage_cap bigint CHECK (overage_cap >= 0),
  updated_at timestamptz NOT NULL,
  CHECK ((policy = 'overage') = (overage_cap IS NOT NULL))
);

-- Everything granted for a tenant and month, across regions, and each region's share of it.
CREATE TABLE ledger.months (
  tenant text NOT NULL,
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  granted bigint NOT NULL DEFAULT 0 CHECK (granted >= 0),
  PRIMARY KEY (tenant, month)
);
CREATE TABLE ledger.grants (
  tenant text NOT NULL,
  month text NOT NULL,
  region text NOT NULL,
  region_total bigint NOT NULL CHECK (region_total >= 0),
  PRIMARY KEY (tenant, month, region),
  FOREIGN KEY (tenant, month) REFERENCES ledger.months (tenant, month)
);

-- Functions (Task 3). As in 002_regional.sql: *_at variants take the time and are for tests; only
-- the variants without it are granted to app_role.

CREATE FUNCTION ledger.month_of(p_at timestamptz) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT to_char(p_at AT TIME ZONE 'UTC', 'YYYY-MM') $$;

-- Set a tenant's monthly allowance and policy (plan D3). Applies to grants from now on; what is
-- already granted stays granted.
CREATE FUNCTION ledger.ledger_set_budget_at(
  p_tenant text, p_allowance bigint, p_policy text, p_overage_cap bigint, p_now timestamptz
) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
  INSERT INTO ledger.budgets AS b (tenant, allowance, policy, overage_cap, updated_at)
    VALUES (p_tenant, p_allowance, p_policy, p_overage_cap, p_now)
    ON CONFLICT (tenant) DO UPDATE SET allowance = excluded.allowance, policy = excluded.policy,
      overage_cap = excluded.overage_cap, updated_at = excluded.updated_at
$$;

CREATE FUNCTION ledger.ledger_set_budget(
  p_tenant text, p_allowance bigint, p_policy text, p_overage_cap bigint
) RETURNS void
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT ledger.ledger_set_budget_at(p_tenant, p_allowance, p_policy, p_overage_cap, now()) $$;

-- Grant region p_region more of a tenant's month (plan D8). Outcomes: granted (region_total is
-- everything granted to that region for the month; it may be unchanged when nothing is left),
-- missing (no budget), closed (the month is neither the current one nor, in the first 10 minutes
-- after midnight UTC, the previous one).
-- Size: min(remaining, max(shortfall, min(share x allowance, ceil(remaining / 2)))), where share
-- is p_share_ppm parts per million (the service's lease_chunk_share; 50000 = 5 %), and
-- remaining = allowance (+ the cap, for overage) - granted to all regions. overage is true once
-- the month's grants exceed the allowance. global_left is what remains for every region after this
-- grant; 0 tells the region the month is used up (M6 plan Task 0b).
CREATE FUNCTION ledger.ledger_grant_at(
  p_region text, p_tenant text, p_month text, p_shortfall bigint, p_share_ppm integer,
  p_now timestamptz
) RETURNS TABLE (outcome text, region_total bigint, policy text, overage boolean,
  global_left bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
#variable_conflict use_column
DECLARE
  v_budget ledger.budgets%ROWTYPE;
  v_granted bigint;
  v_limit bigint;
  v_remaining bigint;
  v_chunk bigint;
  v_grant bigint;
  v_total bigint;
BEGIN
  IF p_shortfall <= 0 OR p_share_ppm < 0 OR p_share_ppm > 1000000 THEN
    RAISE EXCEPTION 'invalid grant request' USING ERRCODE = '22023';
  END IF;
  IF p_month <> ledger.month_of(p_now)
     AND p_month <> ledger.month_of(p_now - interval '10 minutes') THEN
    RETURN QUERY SELECT 'closed'::text, 0::bigint, ''::text, false, 0::bigint;
    RETURN;
  END IF;
  SELECT * INTO v_budget FROM ledger.budgets b WHERE b.tenant = p_tenant;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'missing'::text, 0::bigint, ''::text, false, 0::bigint;
    RETURN;
  END IF;
  -- One row per tenant and month serialises concurrent grants from all regions.
  INSERT INTO ledger.months (tenant, month) VALUES (p_tenant, p_month)
    ON CONFLICT (tenant, month) DO NOTHING;
  SELECT m.granted INTO v_granted FROM ledger.months m
    WHERE m.tenant = p_tenant AND m.month = p_month FOR UPDATE;
  v_limit := v_budget.allowance
    + CASE WHEN v_budget.policy = 'overage' THEN coalesce(v_budget.overage_cap, 0) ELSE 0 END;
  v_remaining := greatest(v_limit - v_granted, 0);
  v_chunk := least(ceil(v_budget.allowance::numeric * p_share_ppm / 1000000)::bigint,
                   (v_remaining + 1) / 2);
  v_grant := least(v_remaining, greatest(p_shortfall, v_chunk));
  UPDATE ledger.months m SET granted = m.granted + v_grant
    WHERE m.tenant = p_tenant AND m.month = p_month;
  INSERT INTO ledger.grants AS g (tenant, month, region, region_total)
    VALUES (p_tenant, p_month, p_region, v_grant)
    ON CONFLICT (tenant, month, region) DO UPDATE SET region_total = g.region_total + v_grant
    RETURNING g.region_total INTO v_total;
  RETURN QUERY SELECT 'granted'::text, v_total, v_budget.policy,
    v_granted + v_grant > v_budget.allowance, v_remaining - v_grant;
END;
$$;

CREATE FUNCTION ledger.ledger_grant(
  p_region text, p_tenant text, p_month text, p_shortfall bigint, p_share_ppm integer
) RETURNS TABLE (outcome text, region_total bigint, policy text, overage boolean,
  global_left bigint)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$
    SELECT * FROM ledger.ledger_grant_at(p_region, p_tenant, p_month, p_shortfall, p_share_ppm, now())
  $$;

-- A tenant's allowance and what has been granted to all regions for a month (default: current).
CREATE FUNCTION ledger.ledger_spend(p_tenant text, p_month text)
  RETURNS TABLE (month text, allowance bigint, granted bigint)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
AS $$
  SELECT m.month, b.allowance, coalesce(t.granted, 0)
    FROM (SELECT coalesce(p_month, ledger.month_of(now())) AS month) m
    LEFT JOIN ledger.budgets b ON b.tenant = p_tenant
    LEFT JOIN ledger.months t ON t.tenant = p_tenant AND t.month = m.month
$$;

GRANT EXECUTE ON FUNCTION
  ledger.ledger_set_budget(text, bigint, text, bigint),
  ledger.ledger_grant(text, text, text, bigint, integer),
  ledger.ledger_spend(text, text)
TO :"app_role";
