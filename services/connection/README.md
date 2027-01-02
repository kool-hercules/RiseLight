# Connection service

A small Cloudflare Worker that a nursery iPad and its phones keep a light
WebSocket to. It lets the iPad leave LiveKit (which bills for connected time)
while nobody watches and still be called back at once, and it lets a phone and
the iPad set up a direct stream on the home Wi-Fi. It never carries sound or
picture.

**The rule: an iPad may be out of LiveKit only while it has fresh proof that the
service can reach it.** On any doubt it joins LiveKit by itself.

## When an iPad leaves LiveKit

`../../utils/connection/idleRest.ts` decides, and only for families in
`IDLE_HOUSEHOLDS`. All of this must hold:

- Nobody has watched for 5 minutes, on LiveKit or directly.
- 15 minutes have passed since it joined LiveKit, and since LiveKit last lost sight
  of a phone. Such a phone may rejoin without asking our server, so nobody would
  call the iPad.
- Its screen would say **Ready**, and the page is on screen. An iPad that is still
  checking whether the camera will ask again stays in LiveKit. The exception: where a
  phone wants to be told of sound or movement (`../../composables/useRoomNotices.ts`, not
  switched on yet), the microphone is on all night, and one that fails or was refused
  neither keeps the iPad in LiveKit nor brings it back. That could cost hours of LiveKit
  each night. Instead it says `sleep` again with what is wrong, and phones read that. The
  service repeats it in `sleep-ok`; without that, as from an older service, the iPad goes
  back to LiveKit and says it there.
- `/connection-check` has just reached it, and the service answered `sleep-ok`.

While away it checks again every 2 minutes. It goes back at once if a check
isn't confirmed within 10 seconds, the line ends for any reason, the page is
hidden or was stopped, it goes offline, the camera might no longer open, or a
phone starts to watch directly. After trouble it waits longer before it leaves
again, up to an hour.

Phones need to know nothing about it: asking for a LiveKit token calls the iPad.
A page that shows no picture after 10 seconds asks again while the room is still
away and the page is on screen: after 20, 40, 80 and 160 more seconds, then every
5 minutes. That is 15 calls in the first hour and 12 in each one after, and none
if the iPad comes in time. The iPhone app's own sound connection asks once more.

- `src/index.ts` checks every request. A stranger's never reaches an object.
- `src/nurseryConnection.ts` is one Durable Object per nursery: the iPad's
  socket, its phones' sockets and at most one open wake.
- `../../utils/connectionProtocol.ts` has the messages and signatures, shared
  with the site.
- `../../netlify/functions/_lib/connection.ts` is our server's side.

| Request | From | Does |
|---|---|---|
| `GET /v1/nurseries/:id/socket` | iPad or phone, with a ticket | Opens its socket |
| `POST /v1/nurseries/:id/wake` | Our server | Calls the iPad to LiveKit; repeated until it answers |
| `POST /v1/nurseries/:id/check` | Our server | Sends the iPad that asked `checked`, proving a wake would arrive. 10 a minute for each iPad |
| `POST /v1/nurseries/:id/access-changed` | Our server | Closes the sockets, refuses older tickets and grants |
| `POST /v1/nurseries/:id/access` | Our server, hourly | Everyone who may use this nursery. Closes anyone else's socket, in case a change was missed |
| `GET /v1/nurseries/:id` | Our server | `{ connectedDevice, asleep, capture }`, about the iPad only |

Every message is in `connectionProtocol.ts`. The service names each sender from
its ticket. A phone's messages reach only the iPad, and the iPad's answer only the
phone that offered that session.

**Permission to stream is not the service's to give.** Our server signs a grant for
one device and its certificate, and the phone and the iPad each check the
other's. The service turns away offers whose grant can't be right.

**What is kept:** nursery and device IDs with each open socket; the open wake; the
time of the last access change; the last list of devices with access, and phones that connected since; used
tickets, for two minutes; the number of checks, for one. 13 hours after the
last of these, with nobody connected, all of it is deleted. No names, session
descriptions or grants are stored, and nothing is logged.

## What it adds in Netlify calls

Per hour, for a family that is switched on. For any other family it adds none.

| Call | How often |
|---|---|
| `/connection-ticket`, iPad | Once every 12 hours, and once per reconnection or access change. Brings its first grant and the list of allowed phones too |
| `/connection-ticket`, phone | Once per opening of the live view, then as above. Brings its first grant too. The iPhone app: twice, for its sound and its picture, in place of its two `/media-token` calls |
| `/direct-grant` | None while connected, if renewed only as a grant nears its end (12 hours) |
| `/direct-access` | None: the list comes with the ticket |
| `/connection-check` | 30 while the iPad is out of LiveKit (every 2 minutes), otherwise none |
| `need-livekit`, offers, answers | None: they go through the service |
| Retried wakes, access changes | None: made by calls that happen anyway, after their response |
| Hourly list of who has access | None: part of the job that runs every 5 minutes anyway. It asks the database once an hour |

An iPad that sleeps all day and night therefore costs about 22,000 calls in 30
days, nearly all of them checks. The limit on Netlify's free plan is 125,000 for
the whole site.

After a failure a device tries again after 1 second, then twice as long each time, up to
15 minutes. Where the family has no LiveKit that is a minute at most, as nothing else can
bring the room back. While the service itself is down, it asks whether that is there, and
our server for a ticket only once it is (`utils/connection/socket.ts`).

## Working on it

Needs Node 22.19 or later, or 24, but not 23, where Wrangler fails to start (the
site stays on 20), and npm 11. No Cloudflare
account: everything runs in Cloudflare's runtime on your machine.

```
npm ci
npm run typecheck
npm test             # every rule
npm run test:live    # real sockets; kills the service and starts it again; key delivery
npm run test:browsers  # by hand, not in CI: WebKit and Chromium connect directly
```

`npm run keys` prints a new key pair for local use. The public half belongs to this
service (`CONNECTION_PUBLIC_KEY`, or any name that starts with it), the private half only to Netlify
(`CONNECTION_SIGNING_KEY`). Putting it online: [HOSTING.md](HOSTING.md).
