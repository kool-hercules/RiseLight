#!/usr/bin/env bash
# Docker restarts LiveKit when it crashes, but not when it hangs. Run every
# minute by cron, this restarts it once its health check has failed for a while:
#
#   * * * * * /opt/riselight-livekit/watchdog.sh
set -euo pipefail
cd "$(dirname "$0")"

id="$(docker compose ps --all --quiet livekit)"
[ -n "$id" ] || exit 0
if [ "$(docker inspect --format '{{.State.Health.Status}}' "$id")" = unhealthy ]; then
  logger --tag riselight-watchdog 'LiveKit is not answering; restarting it' || true
  docker compose restart --timeout 2 livekit
fi
