# Phase 1 together

`together.mjs` plays one evening with everything in it: two iPads and two phones,
real pages, the real functions and connection service, and a LiveKit of its own.
It finds what the checks of single parts can't. It never touches production.

It needs Docker, `npm ci` here and in `services/connection`, and the connection
service's Node version. The browsers, LiveKit and Postgres run in containers with
their own network, so a VPN on this computer doesn't matter. It removes them
afterwards. One run takes about 6 to 8 minutes and is one browser on one path. **Run one at a time.**

```bash
npm run generate
npx -p node@24 node lab/together.mjs chromium direct
npx -p node@24 node lab/together.mjs chromium livekit
npx -p node@24 node lab/together.mjs webkit livekit
npx -p node@24 node lab/together.mjs chromium home
```

`home` is a family that isn't approved for LiveKit: none runs, so nothing can use it unnoticed.

`IDLE=off` keeps the iPads in LiveKit, as for a family without that switch.
`SITE` is another built site to use. `OLD_SITE` is an older one, for an iPad and a
phone that weren't reloaded; without it those two steps are left out. To build
the site from before iPads could leave LiveKit:

```bash
mkdir -p /tmp/old-site && git archive 018eddf | tar -x -C /tmp/old-site
ln -s "$PWD/node_modules" /tmp/old-site/node_modules
(cd /tmp/old-site && npm run generate)
OLD_SITE=/tmp/old-site/.output/public npx -p node@24 node lab/together.mjs chromium direct
```

Each room sends a tone of its own, and "heard" means that this tone comes out at
the phone's speaker. On a failure, see the pictures in `lab/results`.

| Step | What has to happen |
|---|---|
| Idle | Both iPads leave LiveKit and still say Ready. Opening one room wakes only that iPad, showing both wakes the other |
| Ring | Off until it is turned on, which plays the beeps once |
| Second phone | Takes nothing away from the first when it comes or goes |
| Changes from a phone | Light, volume and camera of one iPad: both phones show the same, get the other camera's picture, and hear the room meanwhile |
| A parent talks | Only that room's iPad plays the voice. No phone hears it come back or loses the other room, and none is warned. The room is heard again after letting go, also when the phone vanishes in mid-sentence. After a minute it ends by itself, and the room is heard before the next one |
| A microphone dies while somebody talks to that room | The warning comes as soon as without that, and stays while somebody talks |
| Reload of an iPad | Both phones hear it again untouched. A watching tab from before it was a nursery is open on it from here on |
| Leaving the Wi-Fi (`direct` only) | LiveKit takes over, and the phone goes back to direct by itself |
| No internet (`direct` only, LiveKit is stopped) | Both rooms are still heard, and the iPads say "On the home Wi-Fi only" |
| One iPad vanishes | Both phones say so after 30 s and still hear the other room. After 2 minutes only the phone with the ring on rings, never an iPad |
| It returns | The ring stops and the room is heard, untouched |
| Reload of a phone | Both rooms again, and the ring still on |
| Older pages | An older iPad is heard and never leaves LiveKit. An older phone wakes an iPad |
| A third phone (`home` only) | Is told that two are watching already, and takes nothing from them |
| Leaving the Wi-Fi (`home` only) | The phone is warned as for any lost room, goes on trying, and is back by itself |
| Opened away from home (`home` only) | Says where watching works, doesn't ring, and stops trying until the network changes |
| Sound on the iPads | None, at any time, but for a parent's voice |

In a container WebKit plays the tones a little too low, and cuts most of them into
several lines. The two in use come through whole. Its page can also hang for good, seen once under heavy load, blocked inside the
browser itself. The lab then says that the page has stopped answering.

In WebKit some phone reloads (about one in 15) leave a room heard but its picture
blank: it arrives and is decoded, but the video element doesn't show it. The page
attaches it again by itself, so it is Live about 9 to 15 s after the reload. A room that
stays on "Sound only, no picture" is a fault.

**Not covered here:** direct streaming in WebKit, which hides its address in a
container. The iPhone app, with its notification at 30 s: `ios/alarm-check` (see
`CAPACITOR.md`). Whatever only real devices show: `docs/phase-1-device-test.html`.

# Data in the small window

`node lab/windowSize.mjs` measures what a phone away from home gets from LiveKit with the
picture on the page and in the small window, what the iPad sends meanwhile, and the longest
time without a new picture when the size changes. It needs Docker and `npm ci`, and takes about 6 minutes.
