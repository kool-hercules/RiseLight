# Direct streaming on home Wi-Fi

**Verdict.** It can be stable enough for a baby monitor, if LiveKit stays ready as the fallback and the alarm goes by sound that really arrived. It is proven here between browsers and between iOS simulators, not yet on a real iPad, iPhone or router. Direct should not ship as the only path.

**Design in short.** The phone and iPad open a second, encrypted WebRTC connection that offers only their own Wi-Fi addresses. They set it up with short messages through LiveKit. The phone plays direct while sound arrives on it, and switches to LiveKit when none has for 0.4 seconds. One alarm watches whichever path is playing. Based on [#28](https://github.com/kool-hercules/RiseLight/pull/28); how to run the prototype and the device test are in [README.md](README.md).

## 1. Finding each other and connecting

There is no network scan. The phone makes an offer listing its own addresses, the iPad answers with its own, and WebRTC finds out whether they can reach each other. No STUN or TURN server is configured, so a direct connection can't go through the internet.

- **Messages** go over LiveKit's data channel first. LiveKit names the sender from the token our server signed. Phones need `canPublishData`, which `media-token` doesn't grant them today. A message sent just after joining was lost for up to 2.4 seconds in tests, so the phone repeats its offer until answered and the iPad answers each session once.
- **When to try:** on joining, when the phone's network changes to Wi-Fi, and after a failure with growing pauses.
- **VPN:** the native connection must leave the VPN's address out, or WebRTC may offer nothing else. A VPN that also blocks the local network means LiveKit.
- **iPhone permission:** Apple requires local network permission for native UDP to a local address, but [not for traffic from a web view](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy). So the iPad and the iPhone's video need none, and the iPhone's native sound does. Ask with the app open: in the background iOS refuses without asking. If refused, sound stays on LiveKit.
- **Browser parents:** Chrome is putting local connections behind a permission too. I could not confirm whether WebRTC is included yet. A refusal means LiveKit.

**Starting with the internet down** needs more, and is not in the first builds: a native listener on the iPad announced over Bonjour (a web page can't listen), local signaling secured with keys exchanged beforehand, and a grant (below) already on the phone. It would be for the iOS apps only. A stream that is already running needs none of this and carried on through a simulated outage.

## 2. Security

- **Encryption** is WebRTC's own (DTLS-SRTP), always on.
- **A grant** is a statement signed by our server: this phone, this nursery, this certificate, until this time. The iPad checks it before answering, with the server's public key, so it can do so offline. The iPad's certificate is vouched for the same way. Whoever carries the messages therefore can't put themselves in the middle.
- **Grants last at most 12 hours** and are renewed over the stream every 10 minutes. A sitter's grant ends when their time does.
- **Removing someone** closes the LiveKit room, as today. The iPad takes that as the cue to ask the server who may still watch, and closes the rest. It also asks when LiveKit starts reconnecting, and every 15 minutes while a phone is direct, in step with `expire-sitters` so the database isn't woken more often.
- **Other phones are not interrupted** by a removal, unlike today.

**If the iPad is offline:** a sitter's end time still holds, because the iPad enforces it by itself. A removed person keeps an open direct stream until the iPad is online again or the grant ends, 12 hours at most, and only while on that Wi-Fi. The iPad can always end it on its own screen. A shorter limit would also cut parents off sooner in a long outage.

A wrong iPad clock would move the end time, so the iPad should count from the server's time in the grant.

## 3. Between home and away

- **Leaving direct is immediate:** 0.4 seconds without new sound. Returning takes 5 steady seconds, then 15, 45 and so on up to 5 minutes, so weak Wi-Fi can't flap.
- **LiveKit is up before direct is let go,** and the other way round.
- **A direct stream with no sound for 4 seconds is replaced,** whatever its state says.

What LiveKit does while direct plays decides the gap:

| Standby | LiveKit while direct plays | LiveKit cost at home |
|---|---|---|
| Hot | connected, receiving sound, not played | full connection time, sound data |
| Warm | connected, receiving nothing | full connection time |
| Cold | neither device connected | none |

**The honest limit:** when a phone leaves the house, its LiveKit connection was on the same Wi-Fi, so hot standby doesn't help. Both must wait for the phone to move to the mobile network, as today. Hot helps when direct alone fails. Only a real phone can show how long leaving takes.

## 4. One alarm

The parent is hearing the nursery only when all three are true, on the path being played:

1. **Sound is arriving:** new packets *and* newly decoded sound that the receiver did not make up.
2. **The microphone is alive:** the iPad sends its raw level every second, on both paths. A quiet room has a noise floor (an iPad peaked near -76 dBFS); a muted or crashed microphone sends exact zeros. Below -100 dBFS, or no report, for 10 seconds counts as dead.
3. **The phone is playing:** its audio engine is running.

Thirty seconds without all three raises the alarm, as today. A quiet room never does, because the iPad already sends sound continuously (no Opus DTX). An older iPad sends no level, so rule 2 is skipped for it.

Two things that look like proof and aren't, both measured:

- **Connection state.** It still said "connected" while direct carried nothing.
- **Decoded buffers on the iPhone.** They kept coming at about 100 a second with no packets arriving.

**This gap exists today, without direct streaming.** The iPhone's current rule (`ListeningHealth.swift`) checks that the microphone is published and subscribed and the engine runs, not that sound arrives. Fixing that on LiveKit is the first PR.

## 5. Locked phones, several people, several rooms

- **Locked phone:** the web view freezes, so sound must be native. The app needs its own WebRTC connection beside LiveKit's SDK, whose factory is private. Two ran side by side in the simulator, also in the background. The existing keep-alive, call handling and alarm stay.
- **Video on a locked phone:** the page asks the iPad to stop sending when it is hidden, or the iPad would keep encoding for nobody.
- **Several parents:** every direct phone gets its own stream, and with it its own video encoder on the iPad. Through LiveKit the iPad sends once for everyone. So: sound direct for all, video direct for the first two phones, more phones get video from LiveKit. The device test should set that number.
- **Several nurseries:** path, evidence, microphone and alarm belong to one room. Switching rooms closes the old direct stream at once, as #28 does for LiveKit. A grant names one nursery, and scoped members can't get one for another.
- **One owner for the camera and microphone:** LiveKit's SDK stops the tracks it was given when its room closes. In the prototype that silenced a direct stream that stayed "connected". Each path must get its own clone, from a capture that belongs to neither.

## 6. Who is online, and the iPad's LiveKit connection

**In the first version, yes: the iPad stays connected to LiveKit around the clock, and that is most of the cost.** It carries the setup messages, presence and the instant fallback. "Who is online" works unchanged.

To stop paying for it, a small presence service has to replace it: a WebSocket from each device, held by something like a Cloudflare Durable Object, which doesn't charge for idle connections. Netlify functions can't hold one. The iPad then joins LiveKit only when a phone asks. The prototype does this (cold standby).

Estimate per family and month, at LiveKit's Ship overage prices ($0.0005 a minute, $0.12 a GB): iPad on all day, one parent listening 12 hours and watching 1.5 hours a day, 90% at home.

| | LiveKit usage |
|---|---|
| Today | about $39 |
| Direct, hot standby | about $34 |
| Direct, cold standby and a presence service | about $3 |

The $50 Ship plan already includes about two such families, so nothing is saved until the third. The first version buys resilience and lower delay, not savings.

## 7. Old versions

- The server offers direct only when both apps say they support it, and has an off switch.
- An old phone never asks, and an old iPad never answers. Both use LiveKit as now.
- With cold standby, an old phone would join a room the iPad has left. So `media-token` must wake the iPad for it, and an old iPad never leaves LiveKit.

## 8. Features this must not rule out

Not built. What each needs from the direct path:

- **Talking back.** The direct connection is two-way: reserve an unused return sound line from the start, and turning on the phone's microphone needs no new setup. The iPad plays it and lets one person talk at a time. It needs echo control only while someone talks, since that setting hides quiet sounds, and a switch of the iPhone's audio session. On LiveKit, phones need permission to publish a microphone, which they don't have today. Decide who may talk per role.
- **Clips and history.** Record on the iPad, not in LiveKit: on the direct path LiveKit never sees the media. The iPad keeps a rolling buffer and uploads a clip when asked or on an event. That is one more encoder on the iPad, plus storage, retention and access rules, and it ends today's "never recorded" promise. The single capture owner is what makes it possible.
- **Sound and motion alerts.** Detect on the iPad, the one place that always has the raw sound and picture. Send alerts beside the microphone level on both paths. Phones that aren't connected need push notifications through our server, which don't exist yet. Keep these apart from the "can't hear the nursery" alarm.
- **Several rooms at once.** One connection, path choice and alarm per room, in one app. Each iPad serves only its own room, so its load doesn't grow. The phone asks for small pictures in a grid, and a room that isn't being listened to must still be checked for arriving sound.

## Results

One Mac, with synthetic picture and sound. The sound carries a clock, so "missed" counts nursery time that was never heard, not just silence. The cut is a relay that silently drops everything, like walking out of range. Other work was using the Mac heavily, so read times as rough.

| Direct cut without warning, 5 times each | Sound missed, median (worst) | Switched after |
|---|---|---|
| Hot standby | 0.32 s (0.44) | 0.42 s |
| Warm standby | 0.56 s (0.76) | 0.65 s |
| Warm standby with video | 0.52 s (0.60), 3 cuts | 0.64 s |
| Cold standby | 0.72 s (1.24) | 0.86 s |
| Going back to direct, all modes | 0 (0.12) | |

Cold standby's figure is flattering: the token came from a server on the same Mac. Netlify and a sleeping database will add to it.

| Alarm | Result |
|---|---|
| Quiet room at -76 dBFS, 45 s | no alarm |
| Both paths lost | alarm after 30.3 s; cleared 11 to 18 s after LiveKit returned |
| Dead microphone, stream still connected | alarm after 40 s (10 s to be sure, then 30) |
| Direct connected but silent | switched after 0.45 s, 0.28 s missed |
| LiveKit and our server gone for 40 s | direct carried on, nothing missed |

| Security | Result |
|---|---|
| Forged, missing, another family's, another phone's or another certificate's grant | all refused |
| Person removed, iPad online | stream cut in 0.03 to 0.5 s; the other phone kept playing |
| Person removed, LiveKit down but our server up | cut in 6 to 16 s |
| Sitter's time ends, iPad offline | cut on time |

| First sound after opening, median of 5 | |
|---|---|
| LiveKit only | 0.46 s |
| Direct, set up through LiveKit | 2.7 s (worst 5.9), with LiveKit playing meanwhile |
| Direct, set up through our own socket | 0.57 s |

| Load | Direct | LiveKit |
|---|---|---|
| Sound / 720p video per phone | 44 kbps / 1.1 to 1.8 Mbps | |
| Nursery CPU with 1, 2, 3 video phones (share of one core, two runs) | 18 to 22%, 38 to 53%, 64 to 121% | about flat at 25 to 50% |

The third direct phone was held to a smaller picture. This Mac encoded in software, an iPad uses hardware, so only the trend carries over.

| iPad simulator (the web page) to iPhone simulator (native) | Result |
|---|---|
| Direct cut, 3 times, hot standby | 0.36 s missed (worst 0.44), switched after 0.53 s |
| iPhone app in the background for 19 s | nothing missed |
| LiveKit gone for 10 s | direct carried on, nothing missed |
| Both paths lost | alarm after 30.4 s, cleared 9 s after LiveKit returned |

The iPhone was measured from decoded sound with its volume at zero, so nothing here shows sound coming out of a speaker, or a locked screen. The simulators' first sound took 9 to 21 seconds on the overloaded Mac, which says nothing about a phone. Chromium and Safari's engine also streamed sound and video directly in every combination tried.

## First test on real devices

December 24, 2026: a real iPad (Safari 18.5) sending to a real iPhone (Safari 27.2) over a home router, with the [Safari test](README.md#test-with-a-real-ipad-and-iphone). About two and a half minutes, shorter than planned.

| | Result |
|---|---|
| Connected directly over the home Wi-Fi | yes, six times out of six |
| First sound / first picture | 0.6 to 0.9 s / 0.6 to 0.8 s |
| Round trip | 8 ms (worst 62); no lost sound packets |
| Picture | up to 1280x720, about 14 frames a second |
| Permissions beyond camera and microphone | none on either device |
| Phone off the Wi-Fi for 24 s and 11 s | sound and picture came back by themselves, 0.8 s after the first attempt that got through |
| Page hidden for 5 s | nothing missed |

The iPad took 15 seconds to call the connection failed, so it can't be the one to notice that a phone has left.

**Still open:** a phone locked for a minute or more, the alarm (Wi-Fi came back before its 30 seconds), holding for many minutes, the far end of the home, LiveKit taking over, and the native iPhone app.

## What only real devices can prove

- Sound out of a locked iPhone's speaker for a whole night on the direct path, with calls, Siri and AirPods.
- The local network permission: the simulator doesn't have it.
- Real Wi-Fi: mesh routers, access points that isolate devices, power saving on a locked phone, weak signal.
- The gap when leaving the house and coming back.
- Heat, battery and frame rate on the iPad with one, two and three direct phones.
- That a real iPad microphone never reads as digital zero in a silent room.

## Build plan

See [PLAN.md](PLAN.md). The connection service it needs is specified in [CONNECTION-SERVICE.md](CONNECTION-SERVICE.md).
