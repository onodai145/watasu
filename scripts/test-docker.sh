#!/usr/bin/env bash
set -euo pipefail

container=$(docker run --detach --network none --health-interval=2s "$1")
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
      docker exec "$container" wget -qO- http://127.0.0.1:3000/setup |
        grep -F '<div id="app">' >/dev/null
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
