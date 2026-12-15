# Shared settings for the local stack scripts. Every value can be overridden from the
# environment, for example MOCK_PORT=18090 on a machine where 8090 is taken.
: "${MOCK_PORT:=8090}"
: "${GATEWAY_PORT:=3001}"
: "${ROUTER_PORT:=3000}"
: "${ROUTER_NO_GATEWAY_PORT:=3002}"   # router whose gateway_origin points at nothing
: "${ROUTER_NO_COLLECTOR_PORT:=3003}" # router whose trace collector points at nothing
: "${UNUSED_PORT:=3999}"              # nothing may listen here
: "${UNUSED_OTLP_PORT:=4999}"         # nothing may listen here either
: "${JAEGER_OTLP_PORT:=4318}"
: "${JAEGER_QUERY_PORT:=16686}"
# Short timeouts so fault tests finish quickly; each router value is above the gateway's.
: "${GATEWAY_HEADERS_MS:=1000}" "${GATEWAY_IDLE_MS:=2000}" "${GATEWAY_TOTAL_MS:=5000}"
: "${ROUTER_HEADERS_MS:=2000}" "${ROUTER_IDLE_MS:=3000}" "${ROUTER_TOTAL_MS:=6000}"
STACK_DIR=".stack"
export MOCK_PORT GATEWAY_PORT ROUTER_PORT ROUTER_NO_GATEWAY_PORT ROUTER_NO_COLLECTOR_PORT \
  JAEGER_QUERY_PORT STACK_DIR
