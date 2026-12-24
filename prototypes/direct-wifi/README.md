# Direct Wi-Fi prototype

Plays the nursery straight from the iPad to the phone on the same Wi-Fi, and switches to a local LiveKit server when that path is cut. It answers whether [the design](DESIGN.md) works. **None of this is part of the app:** nothing here is imported, built or deployed by it, and it never touches the hosted LiveKit project or the production database.

| | |
|---|---|
| `core/` | The rules: which path to play, when to alarm, who may connect. Pure code with tests |
| `web/` | The nursery page (used in the iPad app too) and a browser parent |
| `ios/` | A small app: the nursery page in a web view, or a native iPhone parent |
| `server.mjs` | Stand-in for our API and signaling, all in memory, plus a relay the tests can cut |
| `measure/` | The measurements in the design |

## Run it on this Mac

Needs `npm install` in the repository and `brew install livekit`.

```bash
cd prototypes/direct-wifi
node --test core/*.test.mjs
node measure/switching.mjs hot      # or warm, cold: sound missed on a cut
node measure/alarm.mjs              # quiet room, dead microphone, outage, both lost
node measure/security.mjs           # who is refused, and what ends a stream
node measure/load.mjs               # bandwidth and nursery CPU per phone
node measure/engines.mjs            # Chromium and WebKit with each other
```

For the simulators (needs `brew install xcodegen`):

```bash
cd ios && xcodegen && xcodebuild -project DirectWifiPrototype.xcodeproj -scheme DirectWifiPrototype \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath /tmp/direct-wifi build && cd ..
node measure/simulator.mjs /tmp/direct-wifi/Build/Products/Debug-iphonesimulator/DirectWifiPrototype.app
```

It makes and boots its own two simulators, `direct-wifi-iphone` and `direct-wifi-ipad`.

## Test with a real iPad and iPhone

About 25 minutes, plus an optional night. It needs the Mac, a cable and both devices on the home Wi-Fi. Keep using the normal app for the baby: this is only a test. Anyone on that Wi-Fi who knows the code could connect while it runs, so stop it afterwards.

**Set up**

1. On the Mac run `node prototypes/direct-wifi/run.mjs`. It prints an address and a code. If macOS asks to allow incoming connections, allow it.
2. In `prototypes/direct-wifi/ios` run `xcodegen`, open `DirectWifiPrototype.xcodeproj`, choose your team under Signing, and run it on each device.
3. On both, type the address and code. Choose the nursery on the iPad and the parent on the iPhone. Allow the camera, microphone and local network.

The iPhone is green for direct, orange for LiveKit, red for the alarm.

**Check**

| | Do this | It passes if |
|---|---|---|
| 1 | Wait, and talk near the iPad | Green within about 15 seconds, and you hear yourself |
| 2 | Lock the iPhone for 10 minutes | The sound never stops |
| 3 | Leave the iPad in a silent room for 5 minutes | No alarm |
| 4 | Stop the Mac's program with Ctrl+C while green | The sound carries on, still green |
| 5 | Start the program again, use the new code on both, wait for green. Turn the iPhone's Wi-Fi off | Red and an alarm after about 30 seconds. Turn Wi-Fi on: sound returns and it goes green |
| 6 | Walk to the far end of the home and back | Short gaps at most, and it ends green |
| 7 | Call the iPhone, talk for a minute, hang up | The sound comes back by itself |
| 8 | In Settings > Privacy & Security > Local Network, turn the test app off and reopen it | See the note below |
| 9 | Optional: leave both on chargers overnight, iPhone locked | Still playing in the morning, no alarm, iPad not hot |

Test 5 can't show the move to the mobile network, because the Mac's LiveKit server is only on your Wi-Fi. That needs a build of the real app. In test 8 the iPhone may lose LiveKit as well, since here that is also on your Wi-Fi: what matters is that it alarms instead of staying quiet.

Please note for each: pass or fail, roughly how long any gap was, your router's model, and a screenshot of the iPhone's list.
