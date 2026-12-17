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
