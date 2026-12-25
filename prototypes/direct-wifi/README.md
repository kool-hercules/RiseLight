# Direct Wi-Fi prototype

Plays the nursery straight from the iPad to the phone on the same Wi-Fi, and switches to a local LiveKit server when that path is cut. It answers whether [the design](DESIGN.md) works. **None of this is part of the app:** nothing here is imported, built or deployed by it, and it never touches the hosted LiveKit project or the production database.

| | |
|---|---|
| `core/` | The rules: which path to play, when to alarm, who may connect. Pure code with tests |
| `web/` | The nursery page (used in the iPad app too) and a browser parent |
| `ios/` | A small app: the nursery page in a web view, or a native iPhone parent |
| `server.mjs` | Stand-in for our API and signaling, all in memory, plus a relay the tests can cut |
| `field/` | The 10-minute test for a real iPad and phone, in Safari |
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

About 10 minutes, in Safari, with nothing to install. The two devices and the Mac must be on the same Wi-Fi. Keep using the normal app for the baby.

Run `node prototypes/direct-wifi/field/server.mjs`. It prints an address and a code, and saves a QR code as `.context/field-test/open-this.png`. On both devices:

1. Scan the QR code, or type the address in Safari.
2. Safari warns that the connection is not private, because the certificate was made on this Mac a moment ago. Tap **Show Details**, **visit this website**, then **Visit Website**. Nothing is installed, so there is nothing to remove afterwards. If nothing happens, enter the address again in a new tab.
3. Tap **This is the iPad** on the iPad and allow the camera and microphone. Then tap **This is the phone** on the phone, and follow it.

The phone walks through five steps, most important first: is it working, lock the phone, leave the Wi-Fi, walk around, last questions. Both pages measure by themselves. Read a run with `node prototypes/direct-wifi/field/summary.mjs <run.jsonl>`.

**If Safari won't go past the warning,** stop the server and run it with `--install`. It then uses port 17880, starting with a page that installs a test certificate and says how to remove it. The certificate is valid for one day and only for this Mac's address, and its signing key is deleted as soon as it is made. Both devices must use this address.

**Stopping:** the last button on the phone, Ctrl+C, or by itself after 12 hours. The server answers only devices on this Wi-Fi that have the code, and sees no picture or sound.

`node prototypes/direct-wifi/field/dry-run.mjs webkit` (or `chromium`) runs every step in two browsers.

**What this can't show:** LiveKit taking over, sound from the native iPhone app while locked, and calls. Safari won't open a WebSocket to an unknown certificate, so LiveKit is left out here.
