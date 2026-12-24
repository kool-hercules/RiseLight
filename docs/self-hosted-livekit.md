# Running RiseLight on its own LiveKit server

**Recommendation: move.** One $6 a month DigitalOcean server in San Francisco
does everything the app uses today, for about $7 a month in all against $50 for
LiveKit Cloud's Ship plan. Keep a free LiveKit Cloud project as the spare. The
cost is that someone has to own the server: monthly updates, and alerts when it
breaks. Ship two small app changes first (step 1 of the move).

Setup: [infra/livekit](../infra/livekit/README.md). What the owner clicks, the test copy, the night test and the rehearsal: [the rollout](self-hosted-livekit-rollout.md). Prices are the providers'
own, read on 2026-12-23. "Tested" means in the [lab](../infra/livekit/lab/README.md):
the production config, the real web app, server functions and a real Postgres on
one computer. No cloud server has been rented, so nothing here was measured over the internet.

## What it costs per month

Each family: nursery on 24 hours, one parent listening 12 hours a day and
watching 1.5 hours, 30 days. Measured rates: 0.1 Mbit/s for sound, 1.8 Mbit/s for
picture with sound. That is 53 GB and 67,500 connected minutes per family.

| Families | Sent out | Own server | LiveKit Cloud |
|---|---|---|---|
| 1 | 53 GB | **$7** ($6, 1 GB of memory) | $50 (Ship) |
| 5 | 264 GB | **$7** (same server) | $145 (Ship plus extra use) |
| 25 | 1.3 TB | **$13** ($12, 2 GB) | $575 (Scale) or $947 (Ship) |

- Own server includes $1 for a domain ($11.81 a year); $0 if there is one to reuse.
- With two parents doing this, traffic doubles: still $7, $7, and $19 for 25 families.
- The nursery alone uses 43,200 minutes a month, so LiveKit's free plan (5,000) lasts about two days.
- Optional: phone calls instead of push alerts, about $29.
- So the earlier "$6 to $12 a month" holds, plus $1 for the domain.

**Hosts compared**

| Host | 1 GB / 2 GB server | Traffic included, then | Nearest to US Mountain |
|---|---|---|---|
| **DigitalOcean** | $6 / $12 | 1,000 / 2,000 GiB, $0.01/GiB | San Francisco |
| Akamai (Linode) | $5 / $12 | $0.005/GB over | Los Angeles, Dallas, Seattle |
| AWS Lightsail | $7 / $12 | 2 / 3 TB, $0.09/GB | Oregon |
| Fly.io | about $6.70 / - | none, $0.02/GB | not checked |
| Hetzner (US) | from about €18 | 1 TB | Oregon |

DigitalOcean: 99.99% uptime promise, an address that can be moved to a
replacement server, a free firewall and a free uptime check. None of the hosts
checked lists a Mountain region. Confirm where the families are first.

## Does it do everything the app needs?

| The app uses | Own server | Checked how |
|---|---|---|
| Rooms, tokens, roles in metadata | Yes | Tested, web and iPhone |
| Adaptive picture quality, sending only when watched | Yes | Tested: nursery sends nothing with nobody there |
| Deleting a room, listing rooms and people | Yes | Tested through the real functions |
| iPhone native audio | Yes | Tested in the simulator: connects, recovers, is cut off on removal |
| Data messages | Yes | Not used by the app today |
| Networks that block all but web traffic | Yes | Tested with only TCP 443 open: picture in 3.9 s |
| Region failover | **No, Cloud only** | Read in both clients. The spare replaces it by hand |

Tested with server v1.14.1, web client 2.26.2, server SDK 2.20.1 and Swift
client 2.21.0. **No iPhone app update is needed to move**: the app uses the
address our server hands it with each token. (The crash fix below, which has to come first, does need one
if the nursery iPad runs the app rather than the web page.)

## Can a removed person stay or return?

No. Every check passed, including with a modified app that keeps its tokens:

- **Removed:** cut off at once and refused new tokens. On iPhone, within 2 s. The rest of the family misses 4 to 5 s.
- **Their old tokens** still open the family's *old* room, which is empty: removal gives the family a new one. LiveKit doesn't cancel tokens by itself, so this rule in our app is what protects the family.
- **Expired sitter:** refused new tokens at once. A view already open ends at the next five-minute sweep.
- **Removed while the server is down:** they got nothing when it returned, in one run. The five-minute sweep is the backstop.

## Outages and updates

Time without sound, on a heavily loaded Mac, so probably pessimistic:

| What happens | Without sound | Without picture |
|---|---|---|
| Update with `update.sh`'s steps | 2 to 11 s | 2 to 11 s |
| Server crashes, Docker restarts it: **app as it is** | 2 s to more than 40 s | 17 s to more than 40 s |
| The same, **with [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29)** | 2 to 7 s | not reported |
| Server hangs, watchdog restarts it | about 40 to 100 s (94 s measured), then as a crash | same |
| Network gone 22 s | 21 to 22 s | 21 to 22 s |
| Server gone 86 s | 94 to 114 s | 94 to 114 s |

- Everyone came back by themselves after updates, network cuts and long outages.
- **After a crash the nursery can get stuck in a loop**, rejoining every 15 s and
  sending only some of its sound and picture. In 1 of 2 browser runs and 1 of 3
  iPhone runs it had not settled after 40 s. Cause: on a full reconnect the LiveKit client re-publishes the
  camera and microphone while `useMonitorPublisher.ts` stops those same tracks,
  because the parents appear to have left. The fix is
  [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29)
  (open, not merged yet). While LiveKit reconnects, it leaves the tracks alone,
  then publishes or stops for the parents who are really there. In its own 15 lab
  crashes the longest silence was 7.1 s, and it never looped.
- An earlier one-line idea, opening a fresh room on every reconnect, was
  dropped. It needs a new token from our API each time, so when the API was
  failing during the crash too, the nursery was still silent after 46 s. The pull request's version was back in 3 to 4 s.
- LiveKit Cloud probably has the same problem when one of its servers
  fails, since the fault is in the nursery's code (not tested there).
- The iPhone's "sound stopped" alarm goes off after about 30 s. In 2 of 3 crash tests without the fix it did, just before sound returned.
- The server is one machine. If it or its data center fails, monitoring stays down until it returns or the owner switches to the spare.

**Alerts.** Check `https://LIVEKIT_DOMAIN/` from outside. UptimeRobot (free) checks
every 5 minutes and pushes to a phone; DigitalOcean's free check is a second pair
of eyes. Waking someone reliably needs calls: Better Stack, $29 a month billed yearly.

**The spare.** A LiveKit Cloud project on the free plan, switched to by hand
(the way back, below). It carries one family for about two days a month. Past
its limits new connections are refused; LiveKit doesn't say what happens to live ones.

## How much server it needs

One nursery and two phones per family, held to 1 CPU core and 1 GB. No packets were
lost in the reports read. A rented CPU is likely slower than this Mac's core.

| Families at once | CPU, listening | CPU, all watching | Memory | Sent out, all watching |
|---|---|---|---|---|
| 1 | 8% | 7% | 127 MB | 3 Mbit/s |
| 5 | 13% | 15% | 167 MB | 16 Mbit/s |
| 25 | 31% | 49% | 352 MB | 79 Mbit/s |

## Moving over

Do it in the daytime.

1. **Ship two changes first.**
   - **The crash fix**, [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29): merged, deployed, and installed on the nursery iPad
     through a new TestFlight build. **The switch waits for this.** Parents' phones don't need the build.
   - **The new server's address** in `LIVEKIT_EXTRA_ORIGINS`. Each page's security policy is
     fixed when the page is opened, so a nursery page left open for days would be blocked
     from the new server. Deploy, then reopen every nursery and parent web page. The iPhone
     and iPad app doesn't use this policy (read in the code, not tested).
2. **Create the server** with `server.sh create`, and prove that its alarm reaches the owner's phone.
3. **Test it** on a separate copy of the site, overnight, and [rehearse the switch](self-hosted-livekit-rollout.md).
4. **Switch.** Note the three current values, then in Netlify set `LIVEKIT_URL`,
   `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` to the new server's, and deploy.
5. **Move whoever is still connected.** Open connections stay on LiveKit Cloud,
   where the app can no longer remove anyone, and a phone that reconnects would
   look for the nursery on the other server. Delete the rooms in the old
   project (`lk room delete`): everyone rejoins on the new server in seconds.
6. **Check** sound, picture and removing a test phone. Keep Ship for two weeks, then drop to the free plan.

**Way back:** put the three old values back, deploy, and delete the rooms on
the own server if it is still up. A few minutes. Web pages always allow LiveKit Cloud, so nothing needs
reloading.

## What the owner looks after

- Once a month, in the daytime: LiveKit and Caddy versions, `./update.sh`, a look at memory and traffic.
- When an alert comes: check the host's status page, restart the server, or switch to the spare.
- Certificates renew by themselves. Keep the domain and the host's payment card current.
- The server's login and `.env`. Anyone with that key pair can enter any room.

## Likely next features

None of these is built or tested here, except recording's CPU.

| Feature | Server | App |
|---|---|---|
| Talking back to the room | Covered, very little traffic | Parent permission in tokens, playback in the nursery. **iPhone update** |
| Several rooms at once | Covered. More traffic: up to 1.8 Mbit/s per room | One connection per room. iPhone update for sound from several rooms |
| Sound and motion alerts | Nothing, if the nursery iPad does the detecting | Push notifications. **iPhone update** |
| Clips and history | **A second server, plus storage** | A player. iPhone update if native |

### Recording, separately

LiveKit records with its own service, Egress, which also needs Redis. LiveKit
recommends at least 4 CPUs and 4 GB, so it gets its own server ($48 for 4 CPUs and 8 GB)
and can't slow the live picture. Measured for one 720p room:

- Saving the video as it is: 5% of a core. Needs converting before a phone can play it.
- Converting to a playable stream (HLS): 61% of a core, so about 5 or 6 rooms per server.

Recording around the clock at 1.7 Mbit/s is 18 GB a day per family. On top of the table above, per month:

| Families | Server and traffic | Storage, 2 days | Storage, 7 days | Total |
|---|---|---|---|---|
| 1 | $48 | $1 | $2 | **$49 to $50** |
| 5 | $48 | $3 | $12 | **$51 to $60** |
| 25, playable | $240 (5 servers) | $17 | $59 | **$257 to $299** |
| 25, saved as it is | $126 | $17 | $59 | **$143 to $185** |

Storage is Cloudflare R2 at $0.0185 per GB, without its per-request fees. LiveKit Cloud
would charge $0.02 a minute, about $864 a month per family. Recording all day also keeps the
nursery uploading all day (about 2.4 Mbit/s).

**Short clips are far cheaper.** Twenty 30-second clips a day is 4 GB a month.
If the nursery iPad records and uploads them itself, there is no second server
and storage is close to free. Start there.

## Not tested yet

- Real internet, real cellular, a rented CPU, and certificates from Let's Encrypt (the lab makes its own).
- A physical iPhone. The simulator build had two test-only changes: plain `ws://` allowed, and WebRTC allowed to use the Mac's local interface.
- A whole night. The longest runs were minutes.
