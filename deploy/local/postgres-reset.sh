#!/usr/bin/env bash
# Local stack only: drops and recreates the ledger database (ADR 0019) of this container's place,
# LEDGER_PLACE in deploy/local/compose.yaml, and applies apps/ledger/sql. Runs inside a postgres container: once at first start (it is mounted into
# docker-entrypoint-initdb.d), and again from the test harness before each run, so tests always
# see the SQL in the working tree. Never run against a database whose data matters.
#   global    ledger_global    (role ledger_global_app)
#   region-a  ledger_region_a  (role ledger_region_a_app)
#   region-b  ledger_region_b  (role ledger_region_b_app)
# Passwords come from /ledger/secrets (.stack/postgres/<place>, written by scripts/gen-keys.ts) and are read
# by psql itself, so they never appear in a command line or a log.
set -euo pipefail
SQL=/ledger/sql
SECRETS=/ledger/secrets
run() { psql -X -q -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --no-password "$@"; }

run --dbname postgres <<'SQL'
SELECT 'CREATE ROLE ledger_owner NOLOGIN'
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ledger_owner') \gexec
SQL

ledger() {
  local db=$1 role=$2 kind=$3
  run --dbname postgres -v role="$role" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOINHERIT', :'role')
  WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'role') \gexec
SQL
  # psql reads the password itself with a backtick command; it is never an argument. Slow statements
  # are logged for the app role only, without their values: server-wide, a slow ALTER ROLE ... PASSWORD
  # would put the password in the log. scripts/ci-failure-reasons.sh prints them.
  run --dbname postgres -v role="$role" <<SQL
\\set password \`cat $SECRETS/$role\`
ALTER ROLE :"role" PASSWORD :'password';
ALTER ROLE :"role" SET statement_timeout = '200ms';
ALTER ROLE :"role" SET lock_timeout = '100ms';
ALTER ROLE :"role" SET log_min_duration_statement = '100ms';
ALTER ROLE :"role" SET log_parameter_max_length = 0;
DROP DATABASE IF EXISTS "$db" WITH (FORCE);
CREATE DATABASE "$db" OWNER ledger_owner;
REVOKE ALL ON DATABASE "$db" FROM PUBLIC;
GRANT CONNECT ON DATABASE "$db" TO :"role";
SQL
  run --dbname "$db" -v app_role="$role" -f "$SQL/001_schema.sql" -f "$SQL/$kind"
}

case "$LEDGER_PLACE" in
  global) ledger ledger_global ledger_global_app 003_global.sql ;;
  region-a) ledger ledger_region_a ledger_region_a_app 002_regional.sql ;;
  region-b) ledger ledger_region_b ledger_region_b_app 002_regional.sql ;;
  *) echo "unknown LEDGER_PLACE: $LEDGER_PLACE" >&2 && exit 2 ;;
esac
echo "ledger database ready"
