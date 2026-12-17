-- Budget ledger (ADR 0019): what every ledger database has, global or regional.
-- Applied by a superuser as the migration role ledger_owner, which owns every object; apps never
-- use it. psql variable app_role names the ledger's own login role, which gets USAGE on the schema
-- and EXECUTE on its functions only: no table privileges, and no function runs as PUBLIC.
-- Local stack: deploy/local/postgres-reset.sh.
\set ON_ERROR_STOP on
SET ROLE ledger_owner;

REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA ledger;
REVOKE ALL ON SCHEMA ledger FROM PUBLIC;
GRANT USAGE ON SCHEMA ledger TO :"app_role";
ALTER DEFAULT PRIVILEGES FOR ROLE ledger_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- Schema version, for the services' readiness check and the tests.
CREATE FUNCTION ledger.ledger_version() RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, ledger
  AS $$ SELECT '1' $$;
GRANT EXECUTE ON FUNCTION ledger.ledger_version() TO :"app_role";
