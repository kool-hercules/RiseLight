# PR 3 spec: the connection service

A small Cloudflare Worker that iPads and phones keep a light WebSocket to, so an iPad can leave LiveKit and still be called back at once. It never carries sound or picture.

**The rule everything follows: an iPad may be out of LiveKit only while it has fresh proof that the service can reach it.** Any doubt means it joins LiveKit, as today. A fault in the service then costs minutes, not monitoring.

| Part | Contains | Useful alone? |
|---|---|---|
| **3a** | Service, tickets, iPad sleeps and wakes, online status | Yes: saves about 43,200 minutes a month for two iPads that are watched 12 hours a day. Old phones work unchanged |
| **3b** | Phone sockets, direct set-up messages, asking for LiveKit | No: it is what PR 4 stands on |

## Pieces

- `services/connection/`: Worker plus one Durable Object per nursery, named by nursery ID, using hibernating WebSockets. Its own `package.json`, because Wrangler 4 needs Node 22.19 or later and the site is on 20.
- `POST /connection-ticket` `{ nurseryId?, purpose }`: a new Netlify function, returning `{ url, ticket }`, or `{ enabled: false }`. Add its redirect, and its path to `MONITOR_API` in `utils/monitorCache.ts` so it is never cached.
- `utils/connectionService.ts`: the iPad's sleep and wake rules as a pure state machine. `useMonitorPublisher.ts` only acts on it.
- `scripts/security-headers.mjs`: allow `CONNECTION_SERVICE_URL` in `connect-src`.

## Who proves what

- **Devices** ask `/connection-ticket` with their existing credential. It runs the same `authenticate`, `requireNursery` and rate limit as `media-token`.
- **A ticket** is a signed statement (ECDSA P-256): `aud: "device"`, nursery, device, `kind` (nursery or member), purpose, `iat`, expiry 2 minutes later, and the end of a sitter's access if any. It opens a socket and nothing else. It is not a permission to stream; that is PR 4's grant.
- **Sent as a WebSocket subprotocol** (`riselight.v1`, `ticket.<value>`), because browsers can't set headers and URLs end up in logs. The Worker checks it before waking the object, and answers with `riselight.v1` only.
- **Netlify to service:** the same key signs a one-minute statement with `aud: "server"`, the method, path and body hash.
- **The Worker holds only the public key,** so breaking into it doesn't let anyone mint tickets.
- **The service names every sender** from the ticket, never from the message. One socket per device and purpose; a newer one replaces the older (close code 4001).

**Losing access:** wherever the server calls `closeRooms`, it also calls `access-changed`. The object refuses tickets issued before that moment and closes every socket (4003); each device asks for a new ticket, and a removed one gets 401 and stops, as today. Sockets close when a sitter's time ends, and after 12 hours at most. If `access-changed` fails twice, the response says `disconnected: false`. The leftover socket shows whether the iPad is on, but opens no sound or picture.

## Messages

JSON, 32 KB at most, 60 a minute per phone. Unknown types are ignored, so either side can be updated first.

| Part | From | Message | Meaning |
|---|---|---|---|
| 3a | iPad | `ping` (plain text, every 20 s) | Answered `pong` without waking the object |
| 3a | iPad | `check` (every 10 min) | Answered `checked` by the object itself, proving more than `pong` does |
| 3a | iPad | `sleep` | "Nobody is watching; may I leave LiveKit?" |
| 3a | iPad | `awake { wakeId }` | "I'm in the LiveKit room" |
| 3a | Service | `welcome { wake? }` | First message; repeats a wake that is still open |
| 3a | Service | `sleep-ok` | Never sent while a wake is open |
| 3a | Service to iPad | `wake { wakeId }` | Join LiveKit now |
| 3a | Netlify | `POST /v1/nurseries/:id/wake` | A phone was given a LiveKit token |
| 3a | Netlify | `POST /v1/nurseries/:id/access-changed` | Close everything, refuse older tickets |
| 3a | Netlify | `GET /v1/nurseries/:id` | `{ nurseryConnected, asleep, phones }` |
| 3b | Phone | `ping`, `check` | As for the iPad |
| 3b | Service to phone | `welcome` / `presence { nursery, direct }` | Is the iPad on, and can it stream directly |
| 3b | Phone to iPad | `offer { session, sdp, grant }` | Repeated until answered |
| 3b | iPad to that phone | `answer { session, sdp }` or `refused { session, reason }` | One per session |
| 3b | Either | `bye { session }` | Direct stream ended |
| 3b | Phone | `need-livekit` | Direct failed: wake the iPad |
| 3b | Service to phone | `nursery-awake` / `nursery-unreachable` | What came of it |

Only an iPad may send `sleep`, `awake`, `answer` and `refused`; only a phone `offer` and `need-livekit`. A phone's messages reach only the iPad, never another phone.

**A wake is stored, not just sent.** It stays open until `awake`, is sent again every 5 seconds for a minute, and is repeated in `welcome`. After a minute, phones hear `nursery-unreachable`.

## When the iPad sleeps and wakes

1. It joins LiveKit on start, as today, and opens its socket.
2. **Sleep:** no phone in the room, no wake for 5 minutes, and a `pong` in the last 45 seconds. It sends `sleep` and leaves only on `sleep-ok`. No answer in 5 seconds means it stays. Five minutes is meant to outlast LiveKit's own reconnect attempts, which don't ask for a new token; confirm this in test 4.
3. **Wake:** on `wake` it joins LiveKit at once, sends `awake`, and stays at least 5 minutes.
4. **Doubt:** no `pong` for 45 seconds, no `checked` within 10 seconds, or the socket won't reopen in that time: join LiveKit, and keep retrying the socket with pauses of 1 to 60 seconds. It may sleep again after 5 steady minutes.

On the iPad, asleep still reads as connected, with "Nobody is watching". `online` in `/nurseries` and `/family-devices` becomes "in the LiveKit room **or** connected to the service", in one shared function.

## Older app versions

- **Old phone, new iPad:** every new connection already calls `media-token`, on the web and in the iPhone app. For a phone, that function sends `wake` alongside making the token, waits 2 seconds at most, tries twice and never holds back the token. The phone sees the iPad arrive a moment later.
- **New phone, old iPad:** it never asks for a ticket, so it never sleeps. With no iPad on the service, phones use LiveKit.
- **Old server or switched off:** no ticket, so the iPad stays in LiveKit.

## When things break

| What | Result |
|---|---|
| Service down, or its free daily limit reached | iPad back in LiveKit within about 45 seconds plus joining. Phones use LiveKit. Direct streams carry on |
| Service updated or restarted | Sockets may drop and reopen. Who is who is kept with each socket; the open wake and the access time are in storage |
| Netlify can't reach the service, but the iPad can | A 3b phone sends `need-livekit` itself. An old phone waits, and its alarm sounds after 30 seconds |
| iPad loses the internet, Wi-Fi still works | A running direct stream carries on, and the phone warns there is no backup |
| Phone opens the monitor in the 45 seconds before the iPad notices | Waits for the iPad, with the usual 30-second alarm |

**Off switches:** `CONNECTION_HOUSEHOLDS` in Netlify lists the families it is on for; empty means nobody. Removing a family takes effect when the iPad next asks for a ticket, 12 hours at most, or at once by reloading the iPad. Turning the Worker off brings every iPad back within a minute.

## Testing, all on one Mac

No Cloudflare account, production database, hosted LiveKit or Netlify preview.

**Already tried** with a throwaway Worker (Wrangler 4.177, Node 22.24, not logged in): a bad ticket was refused, `ping` was answered, and a socket survived the object going to sleep between two wakes 19 seconds apart, still knowing which device it was. A stored wake was sent again by a timer.

1. **Rules** (Vitest, fake clock): every row of the sleep, wake and doubt rules, including a wake arriving at the same moment as `sleep`.
2. **Service** (local `workerd`): forged, expired, wrong-nursery and pre-removal tickets; who may send what; replaced sockets; object put to sleep, then woken; limits.
3. **Server** (existing Postgres tests): tickets for each role, scoped and expired sitters, removed devices, `wake` failing or slow without delaying the token.
4. **Whole path** (local LiveKit, Worker, Postgres, two browsers): the iPad sleeps after a shortened wait; an old phone build opens and gets sound; kill the Worker, restart it, cut its network without closing the socket; remove a phone while the iPad sleeps. Record time to first sound awake and asleep.
5. **Real iPad, by the owner, before it is switched on:** one night with a phone opening the monitor several times, once after hours of nobody watching.

CI runs 1 to 3 in a separate Node 22 job for the service.

**Accept 3a when** waking adds under 2 seconds to first sound locally, and no test leaves a phone waiting with a reachable iPad asleep.

## Hosting: what the owner does

Not yet. Nothing here is needed to build or test.

1. Create a free Cloudflare account, with two-factor sign-in. The Workers Free plan includes this kind of object.
2. Run the deploy command from the PR's README and approve the sign-in it opens. It prints the service's address.
3. Run the PR's key command once. The public half goes to the Worker; the private half goes only to Netlify.
4. In Netlify, for **production only** (previews use the production database): `CONNECTION_SERVICE_URL` with Builds and Functions scope, and `CONNECTION_SIGNING_KEY` (secret) and `CONNECTION_HOUSEHOLDS` with Functions scope. Leave the last one empty. Redeploy.
5. After the device test, put the family's ID in `CONNECTION_HOUSEHOLDS` and redeploy.

**Cost:** expected $0. The [free limits](https://developers.cloudflare.com/durable-objects/platform/pricing/) are 100,000 requests and 13,000 GB-seconds a day, and one family needs a small share of the requests. The largest user of the second limit is phones refreshing the room list every 30 seconds, at worst about half of it. Beyond the limits the service stops until midnight UTC and iPads go back to LiveKit; the paid plan is $5 a month.

## The alternative without a new provider

The iPad leaves LiveKit but asks a Netlify function every 10 seconds, "is a phone in my room?". The function asks LiveKit, using a signed day pass so the database can sleep. A phone joining the room is the signal, so old phones work here too.

| | Connection service | Asking Netlify |
|---|---|---|
| New account | Cloudflare | None |
| Waiting for a sleeping iPad | A message, sent at once | 5 seconds more on average, 10 at worst, on every open **and every fallback** |
| Running cost for two iPads | $0 expected | About 390 [Netlify credits](https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/) a month, if a call takes 0.2 s. The free plan has 300, then pauses the whole site |
| Setting up direct | Built in | Both devices must join LiveKit briefly each time |
| Code to run | One small service | One function |

It is simpler and would do for 3a alone. It is the worse choice for LiveKit as a fallback, because it lengthens the silence that matters most. Asking less often fixes the cost and makes the wait worse. Netlify's functions stop after 60 seconds, so they can't hold a connection open instead.
