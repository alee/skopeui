#!/usr/bin/env bash
set -euo pipefail

# Build the exact committed tree even when the local API checkout has edits.
mode=${1:?expected check or update}
case "$mode" in
  check) args=(--check) ;;
  update) args=() ;;
  *) exit 2 ;;
esac
revision=$(cat app/contracts/skope-api.revision)
[[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo "Expected a full API commit SHA" >&2; exit 1; }
image=$(git -C "${SKOPE_API_CHECKOUT:-../skope-api}" archive "$revision" |
  docker build -q -f deploy/Dockerfile --build-arg ENVIRONMENT=dev -)

# Both runtimes exercise the same fixture. Only the OpenAPI JSON goes to stdout.
openapi=$(mktemp)
trap 'rm -f "$openapi"' EXIT
docker run --rm --network none --user "$(id -u):$(id -g)" -e PYTHONPATH=/code \
  -v "$PWD/scripts/export-api-contract.py:/contract.py:ro" \
  -v "$PWD/app/tests/fixtures/geometry-contract.json:/cases.json:ro" \
  "$image" python /contract.py > "$openapi"
docker compose -p skope-ui-contract -f base.yml -f dev.yml run --build --rm \
  --no-deps -T --user "$(id -u):$(id -g)" -v "$openapi:/openapi.json:ro" web \
  node scripts/timeseries-types.mjs "${args[@]}" /openapi.json
