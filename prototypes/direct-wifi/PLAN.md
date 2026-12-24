# Build plan: two nurseries on one phone, LiveKit only as a fallback

**Decided by the owner:** at home the phone and iPad stream directly, and LiveKit connects only when that fails. A dropped direct connection may mean a short silence, probably a few seconds. The phone says it is switching, and its alarm sounds if both paths fail.

Everything about direct streaming stays switched off until the owner's test on real devices passes. The reasoning and measurements are in [DESIGN.md](DESIGN.md).

## What it saves

[LiveKit bills](https://docs.livekit.io/deploy/admin/billing/) for connected time plus data sent down. Two iPads, two phones, everyone at home, 30 days, 12 hours of sound and 1 hour of video a night. Calculated, not measured.

| | Connected minutes a month |
|---|---|
| Today, each phone on one nursery | 133,200 |
| Today's design, both nurseries on both phones | 180,000 |
| The same, with direct streaming and LiveKit standing by | 172,800 |
| The same, with an iPad leaving LiveKit when nobody watches (PR 3a) | 136,800 |
| LiveKit only as a fallback, direct down 10 minutes a night | 1,800 |

Use away from home is extra. One full night on LiveKit is 4,320 minutes; the free plan has 5,000 a month and refuses new connections after that.

## Order

| PR | What | Needs |
|---|---|---|
| 1 | Both pictures on one phone, hearing both rooms by default | Started. Off in the iPhone app until PR 2 |
| 2 | Native sound and an alarm for each room | After the lost-sound alarm. TestFlight, real iPhone |
| **3a** | Connection service; an iPad leaves LiveKit when nobody watches | After [#29](https://github.com/kool-hercules/RiseLight/pull/29). Hosting. No phone update |
| **3b** | Phones on the same service: direct set-up messages and the call for LiveKit | After 3a |
| 4 | Direct streaming for the iPad, web and in-app video, with signed permissions of at most 12 hours | After 3b |
| 5 | Direct sound in the iPhone app | After PRs 2 and 4. TestFlight, local network permission |
| 6 | Turn direct on | The owner's device test at home |

No database migration is expected.
