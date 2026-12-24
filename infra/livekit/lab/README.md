# Lab

Runs the production `compose.yaml` on one computer with throwaway keys, a
throwaway Postgres and a made-up certificate authority, then drives the real
web app and the real server functions against it. It never touches production,
its database or LiveKit Cloud.

Needs Docker, about 4 GB of free memory, and the nursery and invitation
endpoints from pull request 28.

```sh
npm ci
# The site's security policy is fixed when it is built, so build it for the lab:
LIVEKIT_URL=wss://live.lab.test npm run generate

node infra/livekit/lab/lab.mjs up
node infra/livekit/lab/flows.mjs watch hotel access sitter
node infra/livekit/lab/flows.mjs crash      # then update, unreachable, down, removedWhileDown
node infra/livekit/lab/load.mjs 1 5 25
node infra/livekit/lab/lab.mjs down
```

| Flow | What it does |
|---|---|
| `watch` | watch, listen, switch rooms, and what the nursery sends in each case |
| `hotel` | the same through a network that only allows TCP 443 |
| `access` | removes someone who uses a modified app and keeps their tokens |
| `sitter` | lets a sitter's access run out |
| `crash`, `update`, `unreachable`, `down` | takes the server away mid-stream and times the gap |
| `removedWhileDown` | removes someone while the server is down |

Recovery times depend on how busy the computer is. Run those flows one at a time.
