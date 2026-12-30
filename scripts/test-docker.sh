#!/usr/bin/env bash
set -euo pipefail

container=$(docker run --detach --network none --volume /app/data --health-interval=2s "$1")
cleanup() {
  if (( $? != 0 )); then
    docker logs "$container" >&2 || true
  fi
  docker rm --force --volumes "$container" >/dev/null
}
trap cleanup EXIT

for ((attempt = 0; attempt < 30; attempt++)); do
  state=$(docker inspect --format '{{.State.Status}}/{{.State.Health.Status}}' "$container")
  case "$state" in
    running/healthy)
      setup_page=$(docker exec "$container" wget -qO- http://127.0.0.1:3000/setup)
      grep -F '<div id="app">' <<< "$setup_page" >/dev/null
      entrypoint=$(sed -n 's/.*<script type="module"[^>]* src="\([^"]*\)".*/\1/p' <<< "$setup_page")
      [[ "$entrypoint" == /spa/assets/*.js ]]
      docker exec "$container" wget -qO /dev/null "http://127.0.0.1:3000$entrypoint"
      exit 0
      ;;
    running/starting)
      sleep 2
      ;;
    *)
      break
      ;;
  esac
done

echo "Docker container did not become healthy: $state" >&2
exit 1
