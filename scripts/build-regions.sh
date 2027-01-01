#!/usr/bin/env bash
# Builds the router, gateway, issuer and classifier once for each region of the config, with only
# that region's tenants and clients in the build (M9 plan D11). The ledger has no config file, so
# its one build (npm run build --workspace apps/ledger) serves every region.
#   scripts/build-regions.sh [config source] [directory]
#       default .stack/config.yaml, from npm run gen:dev, and .stack/build
# Writes <directory>/<region>/apps/<app>, which `spin up --from` takes. Each region is built in a
# copy of the apps, so the regions can build at the same time and apps/*/config stays as it was.
# Logs: .stack/logs/build-<region>.log.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/stack-env.sh
config="${1:-$STACK_DIR/config.yaml}"
builds="${2:-$STACK_DIR/build}"
apps=(router gateway issuer classifier)

build_region() { # region
  local out="$PWD/$builds/$1" app
  rm -rf "${out:?}"
  mkdir -p "$out/apps"
  ln -s "$PWD/packages" "$PWD/tsconfig.base.json" "$out/"
  for app in "${apps[@]}"; do
    mkdir "$out/apps/$app"
    cp -R "apps/$app"/{src,build.js,package.json,spin.toml,tsconfig.json} "$out/apps/$app/"
  done
  node scripts/gen-config.ts --region "$1" --out "$out" "$config"
  for app in "${apps[@]}"; do
    (cd "$out/apps/$app" && node build.js)
  done
}

mkdir -p "$STACK_DIR/logs"
regions=$(node -p 'Object.keys(require("yaml").parse(
  require("fs").readFileSync(process.argv[1], "utf8")).regions).join(" ")' "$config")
pids=()
names=()
for region in $regions; do
  (build_region "$region") >"$STACK_DIR/logs/build-$region.log" 2>&1 &
  pids+=($!)
  names+=("$region")
done
failed=0
for i in "${!pids[@]}"; do
  log="$STACK_DIR/logs/build-${names[$i]}.log"
  if wait "${pids[$i]}"; then
    echo "built ${names[$i]}"
  else
    tail -30 "$log" >&2
    echo "${names[$i]} did not build (see $log)" >&2
    failed=1
  fi
done
exit "$failed"
