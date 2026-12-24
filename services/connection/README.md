# Connection service

A small Cloudflare Worker that a nursery iPad keeps a light WebSocket to, so it
can leave LiveKit (which bills for connected time) while nobody watches and
still be called back at once. It never carries sound or picture.

**The rule: an iPad may be out of LiveKit only while it has fresh proof that the
service can reach it.** On any doubt it joins LiveKit by itself.

- `src/index.ts` checks every request. A stranger's never reaches an object.
- `src/nurseryConnection.ts` is one Durable Object per nursery: the iPad's
  socket and at most one open wake.
- `../../utils/connectionProtocol.ts` has the messages and signatures, shared
  with the site.
- `../../netlify/functions/_lib/connection.ts` is our server's side.

| Request | From | Does |
|---|---|---|
| `GET /v1/nurseries/:id/socket` | iPad, with a ticket | Opens its socket |
| `POST /v1/nurseries/:id/wake` | Our server | Calls the iPad to LiveKit; repeated until it answers |
| `POST /v1/nurseries/:id/check` | Our server | Sends the iPad `checked`, proving a wake would arrive |
| `POST /v1/nurseries/:id/access-changed` | Our server | Closes the socket, refuses older tickets |
| `GET /v1/nurseries/:id` | Our server | `{ connectedDevice, asleep }` |

## Working on it

Needs Node 22.19 or later, or 24, but not 23, where Wrangler fails to start (the
site stays on 20), and npm 11. No Cloudflare
account: everything runs in Cloudflare's runtime on your machine.

```
npm ci
npm run typecheck
npm test             # every rule
npm run test:live    # real sockets; kills the service and starts it again; key delivery
```

`npm run keys` prints a new key pair. The public half belongs to this service
(`CONNECTION_PUBLIC_KEY`), the private half only to Netlify
(`CONNECTION_SIGNING_KEY`). Putting it online: [HOSTING.md](HOSTING.md).
