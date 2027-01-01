# Shared settings for the local stack scripts. Every value can be overridden from the
# environment, for example MOCK_PORT=18090 on a machine where 8090 is taken.
: "${MOCK_PORT:=8090}"
: "${GATEWAY_PORT:=3001}"
: "${ROUTER_PORT:=3000}"
: "${ROUTER_NO_GATEWAY_PORT:=3002}"   # router whose gateway_origin points at nothing
: "${ROUTER_NO_COLLECTOR_PORT:=3003}" # router whose trace collector points at nothing
: "${ROUTER_2_PORT:=3019}"            # region-a's second router, behind the same edge (ADR 0035)
: "${ISSUER_PORT:=3004}"
: "${ISSUER_B_PORT:=3017}"             # region-b's issuer (M9 plan D5); ISSUER_PORT is region-a's
: "${ROUTER_NO_ISSUER_PORT:=3005}"    # router whose issuer_origin points at nothing
: "${REGION:=region-a}"
: "${HOST_DOMAIN:=example.com}" # hostnames are <host_label>.<region>.<domain> (ADR 0031)
: "${GATEWAY_AUDIENCE:=llm-router-gateway}"
: "${UNUSED_PORT:=3999}"              # nothing may listen here
: "${UNUSED_OTLP_PORT:=4999}"         # nothing may listen here either
: "${OTLP_PORT:=4318}"                # the OpenTelemetry Collector (deploy/local/compose.yaml)
: "${METRICS_PORT:=8889}"             # its Prometheus endpoint
: "${COLLECTOR_HEALTH_PORT:=13133}"
: "${QUOTA_PROXY_ADMIN_PORT:=9901}"
: "${JAEGER_QUERY_PORT:=16686}"
: "${QUOTA_PROXY_PORT:=6380}"         # the local Redis proxy (deploy/local/compose.yaml)
: "${LEDGER_DB_PROXY_PORT:=5433}"     # the local PostgreSQL proxy for the ledgers
: "${LEDGER_DB_PROXY_ADMIN_PORT:=9902}"
: "${LEDGER_A_PORT:=3006}"            # regional ledger, region-a (ADR 0019)
: "${LEDGER_B_PORT:=3007}"            # regional ledger, region-b
: "${LEDGER_GLOBAL_PORT:=3008}"       # global ledger
: "${LEDGER_RELAY_PORT:=3018}"        # relay before the global ledger (scripts/ledger.sh far)
: "${ROUTER_NO_LEDGER_PORT:=3009}"    # router whose ledger_origin points at nothing
: "${ROUTER_B_PORT:=3010}"            # region-b router, with ledger-b and gateway-b
: "${GATEWAY_B_PORT:=3011}"           # region-b gateway
: "${CLASSIFIER_A_PORT:=3012}"        # classifier service, region-a (ADR 0021)
: "${CLASSIFIER_B_PORT:=3013}"        # classifier service, region-b
: "${ROUTER_DECIDE_PORT:=3014}"       # router with tier capacities, for the M6 exit proof
: "${ROUTER_PROVIDER_PORT:=3015}"     # router and gateway with one provider per tier, for the M7
: "${GATEWAY_PROVIDER_PORT:=3016}"    # exit proof, which starts and kills the four providers itself
: "${PROVIDER_SMALL_PORT:=8091}"
: "${PROVIDER_LARGE_PORT:=8092}"
: "${PROVIDER_FRONTIER_PORT:=8093}"
: "${PROVIDER_ECONOMY_PORT:=8094}"
: "${EDGE_A_PORT:=8443}"             # the edges (ADR 0031): HTTPS, one per region
: "${EDGE_B_PORT:=8444}"
: "${EDGE_A_PEER_PORT:=8445}"        # where one edge passes connections on to another
: "${EDGE_B_PEER_PORT:=8446}"
: "${EDGE_A_ADMIN_PORT:=9903}"
: "${EDGE_B_ADMIN_PORT:=9904}"
# Region-b's and the global ledger's own stores, telemetry and provider (deploy/local/compose.yaml);
# the names without _B and _GLOBAL are region-a's.
: "${MOCK_B_PORT:=8095}"
: "${QUOTA_PROXY_B_PORT:=6381}"
: "${QUOTA_PROXY_B_ADMIN_PORT:=9905}"
: "${LEDGER_DB_PROXY_B_PORT:=5434}"
: "${LEDGER_DB_PROXY_B_ADMIN_PORT:=9906}"
: "${LEDGER_DB_PROXY_GLOBAL_PORT:=5435}"
: "${LEDGER_DB_PROXY_GLOBAL_ADMIN_PORT:=9907}"
: "${OTLP_B_PORT:=4319}"
: "${OTLP_GLOBAL_PORT:=4320}"
: "${METRICS_B_PORT:=8890}"
: "${METRICS_GLOBAL_PORT:=8891}"
: "${COLLECTOR_HEALTH_B_PORT:=13134}"
: "${COLLECTOR_HEALTH_GLOBAL_PORT:=13135}"
: "${JAEGER_QUERY_B_PORT:=16687}"
: "${JAEGER_QUERY_GLOBAL_PORT:=16688}"
# 1, for the load mix (scripts/mix.sh): region-a's gateway gets a mock provider per tier, on
# PROVIDER_*_PORT, and grants are small, so that some tenants ask for new ones all the time.
: "${STACK_MIX:=}"
[[ -n "$STACK_MIX" ]] && : "${LEASE_CHUNK_SHARE:=0.0001}"
: "${LEASE_CHUNK_SHARE:=0.05}"       # the global ledger's grant size, a share of the allowance
: "${SITE_ID:=local-a}"
: "${SITE_MAX_IN_FLIGHT:=100}"
: "${EDGE_MAX_REQUESTS:=$((SITE_MAX_IN_FLIGHT * 2))}" # open requests per edge, above the line before (ADR 0034)
: "${TIER_MAX_IN_FLIGHT:=}"            # per-tier capacity, e.g. small:40,large:20; empty: unbounded
: "${DECIDE_SITE_ID:=local-decide}"    # router-decide's own site, so its counts are its own
: "${DECIDE_TIER_MAX_IN_FLIGHT:=economy:20,large:10}"
# Timeouts; each router value is above the gateway's. Default: short, so fault tests finish
# quickly. STACK_TIMEOUTS=production uses the apps' production defaults (for load tests).
if [[ "${STACK_TIMEOUTS:-test}" == "production" ]]; then
  : "${GATEWAY_HEADERS_MS:=10000}" "${GATEWAY_IDLE_MS:=45000}" "${GATEWAY_TOTAL_MS:=120000}"
  : "${ROUTER_HEADERS_MS:=12000}" "${ROUTER_IDLE_MS:=50000}" "${ROUTER_TOTAL_MS:=125000}"
  : "${STREAM_HOLD_MS:=600000}"
else
  : "${GATEWAY_HEADERS_MS:=1000}" "${GATEWAY_IDLE_MS:=2000}" "${GATEWAY_TOTAL_MS:=5000}"
  : "${ROUTER_HEADERS_MS:=2000}" "${ROUTER_IDLE_MS:=3000}" "${ROUTER_TOTAL_MS:=6000}"
  : "${STREAM_HOLD_MS:=15000}" # how long a request whose router died still counts as open
fi
STACK_DIR=".stack"
BUILD_DIR="$STACK_DIR/build" # a build per region (scripts/build-regions.sh)
# Key-cache ages in seconds (ADR 0017); short in the test profile so stale-cache tests finish.
# Usable must stay well above the 30 s between refreshes, or a burst can meet expired keys.
if [[ "${STACK_TIMEOUTS:-test}" == "production" ]]; then
  : "${KEY_CACHE_FRESH_S:=300}" "${KEY_CACHE_STALE_S:=86400}"
else
  : "${KEY_CACHE_FRESH_S:=2}" "${KEY_CACHE_STALE_S:=45}"
fi
# Bytes of memory Spin keeps for each request slot between requests, in every app started by these
# scripts (docs/runbooks/deploy.md, "Memory kept between requests").
: "${SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT:=10485760}"
export SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT
export MOCK_PORT GATEWAY_PORT ROUTER_PORT ROUTER_2_PORT ROUTER_NO_GATEWAY_PORT ROUTER_NO_COLLECTOR_PORT \
  ISSUER_PORT ISSUER_B_PORT ROUTER_NO_ISSUER_PORT REGION HOST_DOMAIN GATEWAY_AUDIENCE KEY_CACHE_FRESH_S KEY_CACHE_STALE_S JAEGER_QUERY_PORT STACK_DIR \
  QUOTA_PROXY_PORT QUOTA_PROXY_ADMIN_PORT SITE_ID SITE_MAX_IN_FLIGHT EDGE_MAX_REQUESTS STREAM_HOLD_MS TIER_MAX_IN_FLIGHT STACK_MIX OTLP_PORT METRICS_PORT \
  LEDGER_DB_PROXY_PORT LEDGER_DB_PROXY_ADMIN_PORT LEDGER_A_PORT LEDGER_B_PORT LEDGER_GLOBAL_PORT LEDGER_RELAY_PORT \
  ROUTER_NO_LEDGER_PORT ROUTER_B_PORT ROUTER_DECIDE_PORT DECIDE_SITE_ID DECIDE_TIER_MAX_IN_FLIGHT GATEWAY_B_PORT LEASE_CHUNK_SHARE CLASSIFIER_A_PORT CLASSIFIER_B_PORT \
  ROUTER_PROVIDER_PORT GATEWAY_PROVIDER_PORT PROVIDER_SMALL_PORT PROVIDER_LARGE_PORT PROVIDER_FRONTIER_PORT PROVIDER_ECONOMY_PORT \
  EDGE_A_PORT EDGE_B_PORT EDGE_A_PEER_PORT EDGE_B_PEER_PORT EDGE_A_ADMIN_PORT EDGE_B_ADMIN_PORT \
  MOCK_B_PORT QUOTA_PROXY_B_PORT QUOTA_PROXY_B_ADMIN_PORT LEDGER_DB_PROXY_B_PORT LEDGER_DB_PROXY_B_ADMIN_PORT \
  LEDGER_DB_PROXY_GLOBAL_PORT LEDGER_DB_PROXY_GLOBAL_ADMIN_PORT OTLP_B_PORT OTLP_GLOBAL_PORT \
  METRICS_B_PORT METRICS_GLOBAL_PORT COLLECTOR_HEALTH_PORT COLLECTOR_HEALTH_B_PORT COLLECTOR_HEALTH_GLOBAL_PORT \
  JAEGER_QUERY_B_PORT JAEGER_QUERY_GLOBAL_PORT
