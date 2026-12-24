#!/usr/bin/env bash
# Applies a new version or config with the shortest gap. Everyone connected is
# dropped and comes back by itself, so run it in the daytime, never at night.
#
#   1. Change the image version in compose.yaml (or .env), then: ./update.sh
#   2. To go back: undo that change and run it again.
set -euo pipefail
cd "$(dirname "$0")"

docker compose pull --quiet
# LiveKit waits for everyone to leave on the first signal and says goodbye at
# once on the second. Told goodbye, phones ask for a new way in straight away;
# cut off without a word, they first retry the old one, which takes longer.
# With nobody connected it stops on the first, so a failed signal must not end
# this script: that would leave the server down.
docker compose kill --signal TERM livekit || true
docker compose kill --signal TERM livekit || true
docker compose up --detach --wait --wait-timeout 60
docker compose ps
