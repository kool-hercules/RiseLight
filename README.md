# RiseLight

A full-screen "OK-to-wake" night light that helps little ones know when to stay
in bed and when it's okay to get up — a free, no-hardware alternative to devices
like the Hatch. Built with Vue 3 + Nuxt 3, installable as a PWA.

## Features

- **A daily routine that runs itself**: no nightly tap. Every day the light
  moves through
  - **Story time**: a warm, soft amber to wind down before lights out.
  - **Stay in bed**: a dim, soft warm white through the night (any colour can
    be picked in Settings; a red keeps blue light lowest).
  - **Almost time**: a continuous ramp through blue during the wake-up window
    just before okay to get up.
  - **Okay to get up!**: a soft coral pink at the time you set, held for a set
    time, then the screen goes quiet (near-black, dim clock) for the day.
  Every phase's colour can be changed in Settings.
- **Weekly schedule**: bedtime and okay-to-get-up time per day, with "Same
  every day", "Weekdays & weekends" and "Custom" presets. Settings shows a
  night as its four pictures, and a tap on one edits it. Nothing changes until
  **Save changes**, and the screen says what that means for tonight. Changing
  the length of Almost time moves its start, never the okay-to-get-up time.
- **One-tap nap**: night → short sunrise → 15 minutes of okay to get up. A nap
  that runs into the evening routine hands straight back to it with no get-up
  light.
- **Off for now / Start now**: switch off until the routine's next step (the
  morning cue still comes), or start the night early. Start now right after
  Off for now is an undo: the schedule carries on where it was.
- **Kid-first screen with a child lock**: the kid screen is purely visual -- a
  glow and a painted bunny in its bedroom whose pose is the rule (reading by
  the lamp, tucked in asleep under the moon, stirring as the window warms, up
  and stretching in the sun). While it sleeps and stirs, the bunny breathes
  slowly under its blanket (still with reduced motion). At story time and
  overnight the picture is tinted to the light colour; its real colours return
  with the morning. Settings can swap it for the original line drawing (a moon
  that sets and a sun that rises), or turn the picture off. Parent
  controls open with a tap and hide themselves again. The child lock (off by
  default, a Settings switch) makes taps do nothing: a 2-second hold in the
  top-right corner opens the controls for that visit, and the screen locks
  again when they hide. With the lock off, the same hold turns it on.
  They carry quick brightness and volume sliders for 2 AM adjustments.
- **Ambient sounds**: white / pink / brown noise plus rain, ocean, fan, wind,
  and a soft heartbeat, all **synthesized in the browser** (no audio files,
  perfect infinite loops, fully offline), with volume and a fading **sleep
  timer**. Optionally starts by itself at story time and stops at "okay to get
  up". In settings and the parent controls the **sound icons move with the
  actual audio**. Silent sounds hold still, as does everything when reduced
  motion is enabled.
- **Okay-to-get-up chime**: an optional gentle chime at the wake transition.
- **Installable PWA**: add to home screen, runs full-screen and **offline**
  after a single online visit.
- **Stays awake**: holds a screen wake lock while the routine is armed, and
  warns if the browser can't.
- **Customizable**: per-phase colour and brightness with a live full-screen
  **preview**, story-time length, wake-up window, how long okay to get up shows.
- **Private family monitor**: an optional nursery camera and microphone stream
  for approved family devices. Pair in the room with a one-time QR code, or
  invite someone from your own phone with a link; either way a person approves
  them first, and each device can be revoked on its own. Media is
  live only and is never recorded by RiseLight.

## How it works

1. Set bedtimes and okay-to-get-up times (and optionally a sound) in
   settings. The sunrise starts one wake-up window before okay to get up.
2. Leave RiseLight open, on screen and plugged in by the bed. It runs story
   time → stay in bed → almost time → okay to get up every day on its own.
3. To open the parent controls, **tap the night light**. To keep little hands
   out, **hold the top-right corner for 2 seconds** to lock it (taps then do
   nothing). While locked, the same hold opens the controls for one visit; turn
   the lock off for good with the Child lock switch in settings.
   Controls hide after 15 seconds; settings and help close themselves after
   a minute.
4. On iPhone/iPad, turn on **Guided Access** to keep little fingers in the app.

If the browser blocks a scheduled sound or chime (no recent tap), a tiny dim
speaker badge appears; the next tap anywhere turns sound back on.

## Development

```bash
npm install       # install dependencies
npm run dev       # start the dev server
npm run generate  # static build → .output/public (what Netlify deploys)
npm test          # run the unit and component tests (vitest)
npm run e2e       # build, then run the browser tests (Playwright)
npm run typecheck # type-check
```

## Live monitor setup

The light remains fully local and offline. Monitor mode is optional and needs
three hosted pieces, all free or pay-per-use and idle when you are not
watching: Netlify Functions for the API, Neon (Postgres that scales to zero
after 5 idle minutes and wakes on the next request) for the device registry, and LiveKit Cloud for encrypted realtime
media and TURN. Neon is kept separate from Netlify so database usage can never
count against Netlify's limits.

**Neon's free plan has 100 hours a month**, and the smallest database uses 0.25 of
one per hour awake: about 13 hours awake a day. Beyond that it is suspended until the
next month, and no phone can start watching. So nothing may ask it regularly at a time
of its own. What happens without anybody doing something:

| What | How often it needs the database |
|---|---|
| The watching page, every minute while it is on the screen | In the minute after :00, when an iPad is no longer where it was, and for 2 minutes after anything about the family changed. In between a signed pass answers, good until the next full hour (`netlify/functions/_lib/nurseryPass.ts`) |
| `expire-sitters`, every 5 minutes | At :00. Also at :15, :30 and :45 while a phone is on LiveKit, and on every run while a phone has been in a room without its iPad for less than 15 minutes |
| An iPad that streams on the home Wi-Fi, one whose room a phone may change, and one that parents may talk to | Half a minute after :00 |
| A phone with an open invitation, while it watches | Half a minute after :00, :15, :30 and :45 |

Something new that asks by itself sets its timer with `untilSharedMoment()` (`utils/sharedMinute.ts`), so that it asks in the same minute, or should do without the database.

Each family has a mark in Netlify Blobs, which needs no setup and is part of the plan: a time and a random ID, under a key
that says nothing about the family (`netlify/functions/_lib/familyMark.ts`). A pass counts only while that mark is the same.
**Whatever changes a family's rooms, devices, people, roles or accounts must call `familyChanges()` before it saves.** After a
change made by hand in the database, other phones may show the old state for up to an hour. If the function log
says `Family mark: … failed`, every look needs the database again, as it did before there were passes.

Netlify's free plan allows 125,000 function calls a month and pauses the whole
site beyond that, so nothing may ask the server often for long. While a phone
shows several nurseries it asks for the list once a minute
(`composables/useNurseries.ts`, one timer for the whole page), and a hidden page
asks for nothing. The scheduled `expire-sitters` uses about 8,800 a month.

1. Create a free Neon project and set its pooled connection string as
   `DATABASE_URL` in Netlify, for the Production context only.
2. Apply the schema: `DATABASE_URL=... npm run db:migrate` (safe to re-run;
   it applies each file in `db/migrations` once). Do it on the
   [test copy](docs/test-site.md) first. The newest migration can be taken back if it has a file in
   `db/rollback`: `npm run db:migrate -- --back <file>`. Do either at a quiet
   time: it may hold a lock for up to 3 s.
3. Create a LiveKit Cloud project and set `LIVEKIT_URL`, `LIVEKIT_API_KEY` and
   `LIVEKIT_API_SECRET` in Netlify. `LIVEKIT_URL` needs the Builds scope as
   well as Functions: the build writes its origin into the CSP (and fails
   without it), so redeploy after changing it.
4. Set `CREDENTIAL_PEPPER` in Netlify (`openssl rand -base64 48`) and keep a
   copy somewhere safe. Changing it signs out every paired device.
5. Optional: signing in with Google or Apple, so that a parent's next phone
   needs no code. A provider's button appears once all its settings exist:
   `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, or `APPLE_SERVICES_ID`,
   `APPLE_TEAM_ID`, `APPLE_KEY_ID` and `APPLE_PRIVATE_KEY`.
   - **Give them a value for the Production deploy context only**, never one for
     all contexts, deploy previews or branch deploys: unreviewed code there could
     sign people in. Limiting them to Functions as well needs a
     [paid Netlify plan](https://docs.netlify.com/build/environment-variables/overview/):
     on the free one, production builds can read them too.
   - The return addresses to register are
     `https://<your-site>.netlify.app/sign-in/callback/google` and `/apple`.
6. Run `netlify dev` when testing API calls locally. `npm run dev` still works
   for light-only development but does not emulate the monitor functions.
7. Build the apps with
   `NUXT_PUBLIC_MONITOR_API_BASE=https://<your-site>.netlify.app npm run build:native`.
   The native apps load from the device, so they need the deployed address;
   the build refuses to run without it.

Optional, and off by default: `services/connection` is a small Cloudflare Worker
that lets a nursery iPad leave LiveKit while nobody watches, and lets phones
set up a direct stream with it on the home Wi-Fi. Each has its own switch. It has its own Node version, tests and [hosting steps](services/connection/HOSTING.md).

Also off by default: talking to the room from a phone, for the families listed in
`TALK_HOUSEHOLDS`. Whoever may watch a room may talk to it, babysitters too, until
their access ends. A phone talks on a connection of its own, which may send its
microphone and nothing else; the one it watches on never sends anything. Taking a
family off the list reaches its iPad within the hour, and no phone gets a new
LiveKit connection to talk on from that moment.

There is no limit on how many family devices can be paired; invites and
pairing are rate limited instead. Revoking a device closes the live room, so
everyone else reconnects within a few seconds and the revoked device cannot
rejoin. If the room can't be closed at that moment, the app says so, the server
goes on trying for half a minute, and `expire-sitters` closes it within 15 minutes.

**Signing in** (optional) only ever links a device; watching never asks Google or
Apple anything, and nobody is signed out when they can't be reached. An account
gives access to nothing by itself: it is connected first on a phone that already
shows the rooms (**•••**, **Account**), the one that can do the most before the
others. After that, **Sign in with Google** on the "Link this phone" page links
another browser as the same person. RiseLight stores the provider's ID for the
account and never an email address. Nurseries and babysitters can't connect one,
and in the iPhone app there are only codes for now.

- A connection is told on that person's devices and to whoever manages them. It
  is still told once the account is disconnected, while anybody it let in has
  access. "Undo it" names and removes all of them: who signed in with it, whom
  they let in, and so on (`_lib/accountNotices.ts`). A nursery device added that
  way is removed only if it is ticked, and somebody made owner or admin that way
  is only named; the notice stays while either is left.
- "That was me" counts for that person on all their devices, except when it is
  tapped on the phone the account was connected on: then only there.
- Removing a phone also disconnects the account, since a lost phone may still be
  signed in to it. **Sign out this phone** affects that phone only.
- **Disconnect and delete account** acts in the family it is tapped in. The
  account is deleted once no family uses it.
- Before the first use, apply the migrations. `/privacy/` says what is stored.

The monitor is an extra, kept in Settings > Baby monitor. On the nursery device
choose **Set up this room** there. It asks for the camera and microphone, then shows one
code. A phone that already watches a room puts the device in one of its rooms.
A phone that watches none starts a new family with it, and becomes its owner.
Either way somebody at the nursery approves, if both screens show the same
number. The code renews itself every five minutes; untouched for 15 minutes, the
light comes back. Unless a phone finished it, the monitor is then as it was
before, also after a reload in between: one that was on, on a device that lost its
setup, goes on warning that nobody can watch until it is set up or switched off.
A new device that is cancelled keeps no nursery identity. A nursery in a browser
that no phone is linked to says so in its controls, with two ways out: **Set up
baby monitor**, or **Just a night light**.
More phones are invited in Settings > People & invites.

### What a device opens on

The plain address, a bookmark and the app follow one rule (`utils/startPage.ts`):

| Stored on the device | Opens on |
| --- | --- |
| Set up as a nursery, or its monitor switched on | Always the light, also from `/monitor/` |
| A phone linked as a parent's | Its rooms |
| An iPad or computer linked as a parent's | Its rooms if it was linked since this rule, or **Open on my rooms** is on (Settings > Devices). Otherwise the light: it may stand in a child's room |
| Storage can't be read, or doesn't answer in 2 seconds | The light. The nursery's setup and settings are looked for again every few seconds, and nothing is saved over them until they are read |
| A request to join that still waits, no link | The join screen, also if this device's monitor was left on |
| Night light settings, no link | The light. In the app, a phone whose monitor is off asks "What is this device for?", until somebody has chosen the light |
| **Watch a room** chosen on a phone, no link yet | "Link this phone", where **Use as a night light instead** leads to the light for good |
| Nothing, in a browser | The light, with the first screen described below. `/monitor/` and `/link/` lead to "Link this phone" |
| Nothing, in the app | The question "What is this device for?" |

**The first screen** (`composables/useFirstVisit.ts`) is for somebody who opens
RiseLight in a browser for the first time: story time's picture, lit at any time
of day, silent and unlocked, with **Set tonight's times**, **How it works** and
**Turn off**. It comes once. It never comes in the app or from a Home Screen
icon, nor where storage can't be read or anything of RiseLight is left (a key in
storage, the offline worker): such a device may be in a child's room. It goes
dark after 10 minutes unless somebody used **Set tonight's times** or **How it
works**; a touch elsewhere doesn't count. A tap then lights it for 10 minutes
more, and a reload leaves it dark. A browser that lost all of that can't be told
from a new one. Where the light stays dark because nobody can tell what the
device is, or no phone is linked to its monitor, a **Turn on** button lights it.

Nobody may be there to answer the app's question, or to link a device (an iPad
can lose its storage at night), so two minutes without a touch bring the light on. Once somebody has begun
to link it, that takes 20 minutes, as the code is on another phone. A light that is on
never changes to the rooms by itself, also not through a reload.

The app plans its "okay to get up" notifications a week ahead each time it opens,
also when it opens on the rooms, if the light was used on that phone.

An iPhone's or iPad's Home Screen icon has storage of its own, apart from
Safari's, so it is linked once like another phone.

A nursery device names itself (**Rename** in Settings > Baby monitor) and shows its
name and state on the light: ready, streaming, or what needs attention. The
camera and microphone stay off until a parent opens the live view. If they can't
start, both the light and the waiting phone say so.

**Ready** means a parent can start the camera without anybody touching the
device. How long a permission lasts depends on how RiseLight is opened on the
iPad, best first:

- **The iPad app** keeps its setup and is asked once. If Camera or Microphone is
  later turned off in iOS Settings, the light says so.
- **Safari** asks again soon after the camera closes, unless Camera and
  Microphone are set to **Allow** in its website settings (the page button beside
  the address; RiseLight shows the steps). For 10 minutes after the camera was on,
  Safari answers "granted" either way. So the light says "Checking the camera permission" and
  counts down until the permission has outlasted that, 11 minutes with RiseLight
  open and on screen throughout. Watching, hiding or reloading the page starts
  that again. Once Safari itself says that it isn't on Allow, the light says "Safari may ask
  again" with no countdown, because waiting doesn't change it. Safari can
  also erase the setup after
  [seven days without a tap](https://webkit.org/tracking-prevention/).
- **The Home Screen version** is safe from that erasure, but some iOS versions
  ask for the camera again. Trust it only while the light says **Ready**.
- **Chrome, Edge and other browsers on an iPad** are not for overnight use, and
  setup and Settings say so. They ask again once the camera has been off for
  about a minute, so a parent who starts watching at night waits for a tap
  nobody makes. The phone then says "... needs someone to tap Allow". (From
  WebKit's and Chrome's source, December 2026; not tested on every version.)

Each browser on an iPad keeps its own setup. When moving to another one, set it
up there and choose the same room on the phone. The old one then stops.

A microphone the system has silenced (a call, for example) is opened again by
itself only where the browser is sure not to ask. Otherwise it is left as it is,
and the light and the phones say that it failed.

A browser that can't report its permissions never says Ready.

A family can have several nurseries, each with its own device:

- **Add one.** On the new device, Settings > Baby monitor > **Set up this room** shows its code. On an
  owner's or admin's phone, open the monitor, tap **•••** > **Scan an iPad's
  code**, scan it, choose **A new room** and name it.
  Approve on the nursery device if both show the same number, then confirm on
  the phone. Only that confirmation lets the device in, because a nursery
  device can add and remove people. It then moves to the family by itself and
  says whether its camera connected. Codes work only by scanning, not as links.
  Until a phone has confirmed, or started a family, the device counts as not set
  up. If the phone's answer to a scan gets lost, the same code gives that phone
  its own request back.
- **Not a second family by accident.** The code itself starts nothing: the
  phone that scans it is asked whether it already watches a room somewhere else,
  and the nursery device asks before it starts a new family. A phone is in one family at a
  time. Leaving names the rooms it will stop showing, and a link opened while in
  a family is left unused, says the same, and offers an owner or admin to add
  that iPad to the family instead. Each browser, and the app, keeps its own
  setup, so none of them can tell what another one is linked to.
- **Reconnect a room, or replace its device.** The same steps, choosing that
  room instead of a new one. While a room is off, the monitor also offers
  **Reconnect its iPad** in the picture's place. No room is chosen beforehand,
  those that are off come first, and one that works, or can't be checked, is
  replaced only after one more question. The room keeps its name and viewers,
  and the old device is signed out: its Settings > Baby monitor says that it no
  longer sends the room, and **Use this one instead** there shows a code, which
  a phone has to scan and confirm like any other. If the phone warns
  that the old device could not be disconnected yet, turn its monitor off and
  reopen RiseLight on each phone; the server keeps trying for you.
- **Any code, on any phone.** `utils/riseLightCode.ts` reads every code there
  is, and the scanner says which kind it was shown and what to do. One link may
  carry both kinds of a nursery's code (`?invite=` links the phone, `?claim=`
  adds the nursery): older phones read the part they know. On a phone that is
  in no family, a link with both first asks whether you already watch a room
  somewhere else, and one that only adds a nursery says where to scan it
  instead. Neither says anything about a family.
- **The first room gets a name.** When the first phone is approved and the
  nursery still has the name it gave itself, the phone asks what to call it
  before it opens the picture. **Not now** skips that.
- A nursery device that already has phones paired can't be added until those
  phones are removed on it (Settings > People & invites).
- **Switch.** With more than one nursery, the monitor shows a tab for each,
  and the picture, sound and alerts all follow the one chosen. Everyone in the
  family sees a new nursery, except members limited to certain nurseries.
  Owners and admins rename nurseries under **•••** > **Rooms**, which also shows which are
  on or when they were last seen. **Which iPad is this?** makes that device show
  its name large for ten seconds.
- **See two at once.** In a browser or the iPhone app, the tab **Both** (or **Two**, with a
  choice of which; rooms that are on come first) shows two pictures together: stacked in portrait, side
  by side in landscape. Tap one to enlarge it, and drag it to see the edges. You
  hear both unless you mute one with the switch above its picture. A room you muted stays muted, also
  when you open it on its own, until you unmute it or reload the page. Each room has its own connection and is checked every second, heard or
  not; after 30 seconds without sound it is outlined in red with its name. A room
  with no picture says why: it needs permission, its camera failed, or it is off
  and when it was last seen. In a browser each room also has the page's ring,
  below, and only while the page is open. In the iPhone app each room has
  its own notification, and its own 2 minutes before the ring, with the phone locked too. The
  Android app doesn't offer this, because nothing there would watch the rooms
  with the screen off (`TWO_ROOMS_IN_APPS` in `composables/useTwoRooms.ts`).
- **What "Live" means.** New frames are arriving, the microphone was really
  heard, and this phone is playing it. One line, **Listening**, says so with a small level that only real
  sound moves (`components/monitor/ListeningLine.vue`). After 5 seconds without a frame, the
  monitor says **Picture frozen**. While the browser blocks sound (before the
  first tap), one large yellow **Start listening**
  stands at the top. A touch anywhere turns on the sound, and the ring if it is on, and that first touch
  does nothing else. The iPhone app needs no tap: it starts by itself, and again whenever it stopped. Only where
  its sound can't start at all does it offer **Try again**. With two rooms, the line names only those
  that really give a level. A room the parent muted says **Muted**, and its tab has a small sign. Where a browser can't measure sound (without Web Audio),
  it says **microphone not checked**, and one that doesn't count frames gets
  **picture not checked**. No web page can see the phone's volume or an iPhone's
  silent switch.
- **When something else takes the sound** after it has played (another app, a call), the page
  says so, never **Live** or **Start listening**, and asks for the sound again by itself while it is
  on the screen: after 1 second, then less and less often, down to every 15 seconds. After 5 seconds
  it offers a tap as well. Sound that keeps being taken says **The sound keeps stopping** until it has
  stayed for 15 seconds (`utils/soundHold.ts`), and the room can be muted while it plays. Sound that
  stopped because the page was left doesn't count. The loss and the ring count on meanwhile. The iPhone app and
  the page may both play: neither is meant to silence the other. The app takes the phone's sound only while it plays or listens.
- **Hold to talk** (`composables/useTalk.ts`, off by default) is a button under each room's picture.
  It is there only once that room's iPad has said that it can play a voice, and says **Talking**
  only while the iPad says that the voice really comes out of it, otherwise **They can’t hear you**.
  The microphone is asked for on the first press and is on only while the button is held: letting go,
  leaving the page, a lost connection, a call or a minute ends it. That room is silent on this phone
  meanwhile, others play on. Only one parent can talk to a room at a time. The iPad has no echo
  cancellation, which would take away quiet sounds, so all phones get a faint hiss from that room until the
  parent lets go (`utils/talk/talkSpeaker.ts`). The iPad goes on listening to its own microphone and tells phones
  whether it works, again and again: a word older than 5 seconds on the home Wi-Fi, or 15 through LiveKit, no longer counts. While it does, no phone calls the room lost for the talk. Otherwise a dead microphone is told as soon as ever. Talking has a connection of its own, on the home Wi-Fi or through LiveKit, like the
  picture: if it fails, watching goes on. Through LiveKit it is kept for half a minute after the last word, which counts as connection time there.
- **When a browser gives only silence** for a room whose iPad says that it hears something, on the home
  Wi-Fi, the page says that the sound stopped, never **Live**, and tries by itself: a new Web Audio
  graph, then the audio element (without the Volume boost), then LiveKit, where it stays until the page is
  opened again. If none gives sound it says **This device can't play the sound**, and goes on trying
  every 30 seconds (`utils/deafSound.ts`). Where the browser stops the audio element for want of a tap,
  it offers one. If the sound recovers before LiveKit has it, the room stays on the home Wi-Fi.
  Once the page is sure of the silence (the iPad has said 8 times, a second apart, that it hears something), it counts as lost from the
  last sound really played: the message after 30 seconds, and the ring after 2 minutes if it is on. Pauses between
  cries don't start those 8 over. A nursery that is only quiet never gets there. A moment of sound doesn't end the
  loss: while the room is nearly silent it waits, and 3 loud seconds that come out as nothing go on with it. It ends
  after 10 seconds of sound, or when a loud second is played after that wait (`utils/silentLoss.ts`).
  `tests/deafPhone.test.ts` checks it against simulated nights that know what was really played. Where the last sound is already long ago
  (after a call, a sleep or a silent stretch), the first repairs get 10 seconds before it is told or rings, and
  the message names the time from which a sound can have been missed. The ring then plays through Web Audio and through an audio element, as
  one of them may still be heard. The page can't know that, so it says that you may not hear it, and
  that the alarm can't ring if the browser refuses both.
- **Zoom.** Pinch a picture, or tap it twice, and drag to move around in it, up to 4
  times. It stays in its own frame, never zooms the page, and ends when another room
  is opened. A small sign says how far it is zoomed. In **Both** a zoomed picture asks LiveKit for
  as sharp a stream as one room does, but not while the screen is dimmed (`composables/usePictureZoom.ts`).
- **How sharp it is.** An iPad's camera is opened at 1280 × 720 and 15 pictures a second. On the home Wi-Fi
  a family in `SHARPER_HOUSEHOLDS` gets 1920 × 1080 while one phone shows the picture so large that it
  would show (on its side, enlarged or zoomed), and in the dark 5 pictures a second, each with up to three times the light. On a
  poor connection, when the sound of any phone suffers, a locked one's too, or on an iPad that can't keep up,
  it goes back to what it was, and remembers that for the phone (`utils/direct/sharperPicture.ts`). So it does for
  every phone when the system takes the camera twice during 1920 × 1080, as it does on an iPad that is too hot. LiveKit is
  never sent more than the first. An iPad knows only its own phones: two on one Wi-Fi notice each other only by
  what it does to their connections. `lab/picture.mjs` measures it.
- **Save a picture.** The camera button above a picture saves it to this phone, with
  night view if that is on, and never uploads or records anything. It is always the whole picture: Photos
  can cut it later, but what a zoom left out could not be had back. On an iPhone's browser
  it opens the share sheet, for **Save Image**; other browsers download it. Neither tells the
  page whether it was kept, so only the iPhone app, which may add to Photos and see nothing there,
  says **Saved**. The Android app doesn't offer it yet (`utils/savePicture.ts`). It needs a live
  connection and a picture that moves. Where the button would make the picture smaller, as with
  larger letters, it stands under **•••** instead (`components/monitor/SnapshotButton.vue`).
- **Dim the screen for the night**, under **•••**, makes the page almost black while it
  stays open and the sound goes on. Any tap brings it back. A lost sound, **Start listening**, **Stop**
  and a phone that won't keep its screen on stay as bright as ever, and it is never
  dark while a room is gone. It isn't the same as locking the phone, which stops a web page and its
  warnings. The iPhone app goes on when locked, and says what a lost sound would do then: ring, notify,
  or nothing at all (`utils/lockedPhone.ts`), and that a phone call stops the sound. A page can't turn down the backlight, so screens that
  aren't OLED still glow a little (`components/monitor/DimScreen.vue`).
- **The watching page** has nothing over a picture but the sign of a zoom and, for a moment, whether a picture was saved. Above it stand the room, whether
  it is live and whether it is heard. Warnings of lost sound, and **Start listening**,
  have a place at the top that no sheet covers and nothing scrolls away. What to know
  before the night stays at the foot, a line each: whether this device rings, that a
  page can't alert a locked phone, a screen that may turn off, a ring that can't
  sound. The first line opens the ring's switch and when sound was lost in the last
  24 hours. The rest is under **•••** (`composables/useWatchPlaces.ts`).
- **When the sound is lost.** The page says so in red from the first second, with
  the time from 30 seconds, when the iPhone app also sends a notification. A browser page can't notify, and says that
  beforehand. Nothing rings unless someone turned on **Ring if the sound stays
  gone for 2 minutes** on that device. It is off by default, and turning it on
  plays the beeps once, so they know that they can hear them.
- **Before the first tap** a browser plays nothing, so it can't ring, and the page
  says so. A room that was received is watched all the same, through every retry: its loss
  shows at 30 seconds, next to **Start listening**, and is in the list. A tap during a loss
  turns the ring on, counted from the moment of the loss. If the 2 minutes are already
  over, the page says that the tap will sound the alarm, and it does, except that a room
  gets 8 seconds to be heard again when the phone was just asleep. A room that was never
  received says **Nothing heard** once there was no connection for 30 seconds in a row.
- **The ring in a browser** works on the home Wi-Fi and on LiveKit, muted or
  not. On LiveKit it needs the room's sound to have been there once, so a room
  that is off when the page opens doesn't ring. It can ring only while the page
  is open on the screen. The 2 minutes count from the last sound, and only 10
  seconds of steady sound start them over, so a room that keeps dropping out
  still rings, unless it is heard for a good part of the time
  (`createLossCount` in `utils/soundEvidence.ts`).
- **A nursery never rings** and has no switch, also in a tab opened before the
  device became one (`composables/useLostSoundRing.ts`).
- **Change the light, the sound and the camera from the phone** (off unless the family is in
  `CONTROL_HOUSEHOLDS`). Under the picture: the light on, off, its brightness in
  steps of 5 and a few colours; the sound on, off, its volume in steps of 5 and
  which of the eight. The phone shows only what the iPad has confirmed. Owners,
  admins and caregivers can, babysitters can't; the iPad asks our server who may
  (`netlify/functions/room-control.ts`), obeys nobody once it couldn't for five
  minutes, and checks every value itself
  (`utils/roomControl/`). Changes fade and are never saved in Settings. They hold
  until the plan's next change: a light switched off comes back with the sunrise,
  one switched on by day makes way for story time, and a sound that was stopped,
  started or made louder is as saved again when the plan next starts or stops it.
  The sleep timer still ends a sound. Neither changes the other. Whoever changes
  something at the iPad takes over at once. Where the iPad's browser wants a tap
  before it plays, the phone says so. Messages use the connection that brings the
  picture, at home or through LiveKit. The front or back camera can be chosen
  where the iPad has both and its browser won't ask first. The picture stops for
  a moment, the sound goes on, and if the new camera gives no picture the old one
  comes back (`turnCamera` in `composables/useMonitorPublisher.ts`). It lasts
  until somebody chooses a camera on the iPad or its page is loaded again.
- **The screen stays on** while a browser or the Android app has the monitor
  open. If the browser
  refuses, for example in Low Power Mode, the page says so.
- **Remove one.** An owner or admin taps **Remove** next to the room, under
  **•••** > **Rooms** or in Settings > Baby monitor on their phone, and confirms. Its device
  loses access, its camera and microphone stop, and its Settings > Baby monitor
  says so and can set it up again. The room disappears for everyone, and its name can be used
  again. Anyone watching or listening is told it was removed and picks another
  room themselves; the app never picks one for them. Someone who could only
  see that room has no nursery until they are invited again, and unused
  invitations limited to it stop working. A family's last nursery can't be
  removed, only given a new device.

Phones on a build from before nurseries could be switched only know the room
they were paired in. If that room is removed, the server refuses them and they
stop monitoring until RiseLight is updated; they are never moved to another room.

A family with one nursery sees no buttons to switch and no room names in alerts.

### Inviting someone from your phone

An owner or admin can invite another adult without touching the nursery device:

1. On your phone, open the monitor's ••• button (or Settings > People &
   invites) and tap **Invite someone**. Pick what they can do and how long the
   invitation works (1 hour, 24 hours or 7 days), then share the link, or read
   out the short code (`RL-XXXXX-XXXXX`).
2. They open the link on their own phone (or type the code at `/join/`), enter
   their name, and see a six-digit code. They can close the page and come back;
   the request waits up to 24 hours.
3. Your ••• button shows a badge. Call them, type the code they read out, and
   tap Approve. There is no push notification, so open RiseLight to see it.

Your phone never shows what the code should be, and the server never sends it
to anyone who can approve, so it can only come from the person joining. The
fifth wrong code turns that request down (others are unaffected), and a new
invitation is needed. Turning someone down takes one tap and no code. Pairing in
the room is different: there you compare the code on both screens.

| Role | Watch and listen | Add their own phone | Invite, approve, revoke |
|---|---|---|---|
| Owner (one) | yes | yes | everyone |
| Admin | yes | yes | caregivers and babysitters |
| Caregiver | yes | yes | no |
| Babysitter | until a set time | no | no |

The nursery device can approve any request, admins included, because being in
the room is the original proof of trust. It can revoke any phone, but only a
phone can remove a person. A device that has just joined waits before some of
this, see below. Older nursery builds don't show remote requests;
approve those on a phone. Older phone builds show them but can't send a code, so
the server refuses and says to update.

**Who has access** lists people, with their phones under them. Revoke ends one
phone and leaves the person's others; **Remove person** ends all of them.

For its first 7 days in a family, a phone or nursery device can't remove the
owner, an admin, or any device that was linked before it, can't put another
device in such a nursery's room, and a nursery device can't let in an owner or
an admin. Everything else works at once, and the app says from when the rest does
(`_lib/newDevices.ts`). Connecting and disconnecting one's own account waits too,
while that person has an older phone. So does undoing a connected account, if
that would remove anything older than the device that asks. For a phone that
became another person's by joining two entries, the 7 days start then.

A device only waits while another linked one, past its own 7 days or there before
it, could do it instead. A family's first phone and first nursery device never
wait, nor does a device linked before this rule. If all older devices are gone
but still linked, such as a phone and an iPad stolen together, a new phone does
wait, up to 7 days. The way out is another phone that has been there longer, or a
new family: first **•••**, **Leave this family** (**Sign out this phone**, with
an account connected), then start one with an iPad that isn't linked to the old
family; a linked iPad gives no code for it. Scanning a code without leaving first
would add that iPad to the old family, where the stolen phone can watch.

The rule trusts whichever device joined first. If a phone nobody knows is
already linked and a parent changes phones that week, the new phone can't remove
the unknown one, but the nursery iPad can. So remove an unknown phone before
changing devices, on a phone you have had longer or on the iPad. The notice says
so too.

The owner and every admin are told of each phone and nursery device that joins,
and of each phone that becomes another person's by joining two entries, on the
watching page, until they answer. An answer on the phone that let it in, on one
that joined later, or on one that is still waiting, counts for that phone only.
Admins are also told when the owner connects an account (`_lib/additions.ts`).
It comes with the list of nurseries, so nothing more is asked of the server.

An invitation works once and gives nothing until someone approves it. The
server stores only hashes of the link's token and the code, so they can't be
shown again: cancel a lost invitation and make another. The token travels in
the link's fragment (`#i=`), which browsers never send to a server, and the
join page removes it from the address bar at once. When a babysitter's time is
up they can't reconnect, and `expire-sitters` (a Netlify scheduled function,
every five minutes) closes a view that is still open. It closes only rooms with
someone in them who has lost access, or that a nursery has moved on from, and
tries again on the next run if that fails. With several nurseries it ends the
view in whichever room they are in and leaves the others alone, and it also ends
a view of a nursery that is not on that person's list.

**Add another phone of mine** does the same for your own second device, with a
15-minute invitation. The app, each browser and a Home Screen icon on the same
phone are linked apart.

A phone whose access has ended says "This phone was signed out". **Link this phone
again** first asks the server: a link that is good after all is kept and the rooms
open, and without an answer nothing is given up. An invitation opened on such a
phone replaces the ended link, and the server is asked again just before that.

A phone (not an iPad) that was set up as a nursery can become one to watch from:
an invitation opened on it offers that, and so does Settings > Devices. It asks
who can watch it, names them, and changes only after a second, clear yes. In a browser
it first has to be closed in every other tab, which would go on sending. With
the child lock on, the notice only says where the setting is. Without an answer
from the server nothing changes. The invitation isn't spent and goes on
afterwards. The server has no way for a nursery to remove its own room: phones
that watch it keep it in their list, as off.

Monitor credentials are stored in the iOS Keychain. The web fallback uses
local storage for development and foreground-only viewing, so production family
monitoring should use the native iOS app.

On the iOS app the parent's nursery audio plays natively, so it keeps going
with the phone locked and mixes with other apps (a YouTube video or music no
longer interrupts it), and sends a notification
if the nursery, the connection or just the sound is gone for 30 seconds (about
40 if the nursery's microphone goes dead). The phone's Silent and Focus settings
decide whether that is heard; on an iPad it is silent. "Ring if the sound stays
gone for 2 minutes" is off until a parent turns it on for that device: then it
rings, even on silent. A nursery never does. A quiet room sets neither off. That includes opening
the app while a nursery it has played before is off. The monitor has a
**Background sound** toggle (default on): on keeps playing when you leave the
app or lock your phone; off plays only while RiseLight is open and resumes when
you return. Mute is in the app; there are no lock-screen controls. A phone call
or Siri still pauses it, and it resumes when they end. Force-quitting the app
stops it (a "Nursery monitor stopped" notification follows within about 90
seconds), and the nursery device must stay open and plugged in. Android and
browser parents hear audio only while the page is in the foreground. See
CAPACITOR.md for building and shipping to TestFlight (`npm run release:ios`).

Each room has its own **Volume** beside its mute button (Normal, Loud, Louder, Max),
kept on the device by the room's ID. A room without one plays at what the device was
set to when one Volume went for every room, or at Louder: a nursery's microphone arrives
far quieter than speech on a call. Normal is what the nursery sends; only Mute silences
a room. Volume changes only what is heard: alarms, loud-room alerts and "Live" go by the
sound before it. In a browser each level adds 12 dB ahead of a leveller,
a limiter and a soft clip, so quiet stirring comes up while a cry stays under
full scale. Two loud rooms would still add up past it, so all rooms share one more limiter. iOS Safari plays it with a 'playback' audio session so the silent
switch doesn't mute it; an older iOS without that API keeps the unboosted
audio element instead. In the iOS app the levels are +0, +10, +15 and +20 dB
(10x, the most it can apply), and the gain backs off whenever a loud sound
would clip. Keep the parent device out of the nursery at
the higher levels, or the nursery will pick it up and feed back. **Night view**
(Off, On, Strong) is a display-only gamma curve that lifts dark parts of the
picture without blowing out a lit room; Strong is greyscale. It cannot add
detail the camera did not capture: the nursery device has no infrared light,
so in a truly dark room the picture stays black. The night light's own glow
(red by default) is the only light the camera gets, so a little more night
brightness helps the picture more than any setting here.

QA tips:

- `?clock=06:29&rate=120` starts the simulated clock at 06:29 today and runs it
  120× faster, so the default 30-minute sunrise (06:30, okay to get up at 07:00) plays
  out in 15 seconds.
- `?clock=2026-10-17T05:50` starts at a full local date and time, to test a
  specific weekday's schedule row (e.g. a Saturday wake-up).
- `?clock=2026-10-16T19:05&rate=240` walks a whole evening: story time → night.
- Fresh `localStorage` and `sessionStorage`, without the service worker, show the
  first screen. In the app the first-run parent controls are pinned open; left
  untouched they hand back to the kid screen after two minutes.
- `npm test` pins `TZ=America/New_York` so the DST cases really cross DST.

## Testing

Three layers, all run in CI (`.github/workflows/ci.yml`; the browser tests are
dealt out over 14 machines, which together run each of them once):

- **Engine tests** (`tests/*.test.ts`, node): the routine, settings, audio
  engines, service worker and the e2e static server, with `TZ` pinned to
  `America/New_York`.
- **Component and composable tests** (`@vue/test-utils` + happy-dom, opted into
  per file with `// @vitest-environment happy-dom`, fake timers): the child-lock
  hold, the parent controls, and the page wiring extracted into
  `composables/useRoutineAudio.ts` and `composables/useParentLayer.ts`, which
  take their players as arguments so tests can pass fakes.
- **Browser tests** (`e2e/`, Playwright, Chromium, and WebKit for the
  watching page and the nursery's own): the child lock, the
  first-run hand-off, offline launch from the service worker, the monitor's
  privacy rules (the worker never caches API responses; leaving a family
  removes the device secret and any cached API response), and the mobile
  audio-unlock tap, plus joining from an invitation (`e2e/join.spec.ts`) and the
  security headers (`e2e/securityHeaders.spec.ts`).
  They run against the static `npm run generate` build, served with its
  `_headers` (so under the production CSP) on a port in 4310-4909 picked from
  the checkout's path, so parallel worktrees don't collide (override with
  `E2E_PORT`). Every spec fails on any Content-Security-Policy violation
  (`e2e/fixtures.ts`).

```bash
npm test            # first two layers
npx playwright install chromium   # once
npm run e2e         # generate + browser tests
npx playwright test e2e/offline.spec.ts   # one spec, against the last build
```

`e2e/offlineUpdate.spec.ts` takes an open page through deploys with the Wi-Fi
failing at each stage, in Chromium and WebKit. It makes its deploys from the one
build, by renaming its files.

The API tests that need Postgres (`tests/familyInvites.test.ts`,
`tests/monitorDatabase.test.ts` and others) are skipped unless
`MONITOR_TEST_DATABASE_URL` points at a disposable database; CI always runs
them.

Anywhere but on the live site, the functions refuse to run with settings that aren't
plainly test values. A hosted copy to try a change on, with made-up families, and one
command that checks it: [docs/test-site.md](docs/test-site.md).

**Before publishing**, look at the `passed` job of the run for the newest commit
of `main`. It is green only when every check passed for exactly those files. When
the PR was already tested with the same files, main's run points to that run
(`same-tree`) instead of repeating it. A newer push to `main` stops the run of an
older one. `gh workflow run CI --ref main` runs everything, the iPhone build too.

Updating Playwright means changing the image in `ci.yml` along with
`package-lock.json`; `tests/ciScripts.test.ts` fails when they differ.

Notes: the audio spec runs against Chromium's real autoplay policy. Playwright
grants the page a user activation whenever it runs script there (evaluate,
locator and `expect` queries, trace DOM snapshots), so that spec reads the
badge through console messages and taps with raw touchscreen input until the
tap has happened. Press-and-hold specs step the page's timers with
`page.clock` rather than waiting in real time. In CI a spec that only passes
on retry fails the run. To run what one machine of CI ran:
`node scripts/ci/deal-browser-tests.mjs 3/14` (after `npm run generate`). A change to
anything under `pages/`, `components/`, `composables/`, `utils/` or
`public/sw.js` needs `npm run generate` before re-running a single spec; with no build at all the server refuses to start.

## Technical details

- **Vue 3 Composition API + Nuxt 3**, statically generated (`ssr: false`,
  Nitro `static` preset) and deployed to Netlify.
- **Security headers** (CSP, HSTS, `frame-ancestors`/X-Frame-Options,
  nosniff, Referrer-Policy, Permissions-Policy) are written to
  `.output/public/_headers` by `scripts/security-headers.mjs` as part of
  `npm run generate`, not in `netlify.toml`: the CSP allows Nuxt's one inline
  config script by its SHA-256 hash, which changes every build. `connect-src`
  also gets the `LIVEKIT_URL` origin (when it is not LiveKit Cloud) and the
  `NUXT_PUBLIC_MONITOR_API_BASE` origin (when set), and deploy previews may
  frame Netlify's review Drawer. A new third-party origin (an API, font or
  analytics host) needs adding there, or the browser will block it.
- **Offline worker** (`public/sw.js`): saves each build whole, from the list
  `npm run generate` writes to `.output/public/offline-files.json`
  (`scripts/offline-files.mjs`), and opens the newest build that is whole. See
  [Offline worker](#offline-worker).
- **Tailwind CSS**, **TypeScript**.
- The routine is a **pure function** (`utils/routine.ts`): `resolvePhase(now,
  settings, override)` derives the phase on every tick from the weekly schedule
  plus at most one override (`on` / `nap` / `off`), so edits and reloads always
  land on the right phase. Built on local calendar dates, so DST is handled by
  `Date`.
- State lives in **module-singleton composables** (`useSettings`, `useAmbient`,
  …), persisted to **localStorage** with schema versioning, validation and
  migration (settings v3, which stores each day's okay-to-get-up time and
  migrates v1/v2 sunrise starts to it exactly; the override in its own key). (The
  audio engines are framework-agnostic and unit-tested with fake AudioContexts.)
- **Web Audio API** for the chime (`utils/chime.ts`) and ambient sounds
  (`utils/ambient.ts`) — no audio assets shipped.

### Note on audio & going native

Continuous audio plays reliably only while the screen is on / the tab is
foregrounded (the wake lock covers the plugged-in bedside case). Background /
locked-screen audio is **not reliable in a PWA** — iOS suspends the AudioContext.
Closing that gap (background audio, alarm notifications when the app is closed,
app-store presence) is the reason to wrap this same codebase in **Capacitor**
later; it needs no rewrite.


### Offline worker

What the nursery iPad opens at night without Wi-Fi is up to `public/sw.js`.

- **A launch** waits up to four seconds for a new build, then opens the newest
  one that is saved whole. Until this worker has saved its first build, it opens
  the site's own page, and the one that the worker before it kept only when the
  site doesn't answer. One reload is normally enough after a deploy; on slow
  Wi-Fi, or within half a minute of a download that hung, a later one gets it. No
  page reloads by itself.
- **A device that can't save** (no room, a file that is missing) keeps opening
  the last build this worker saved, online too. Nothing on the screen says so; the
  browser's log does: "The newest RiseLight is not saved on this device".
- **A new worker gets in by itself.** It installs at once, takes over three seconds
  later and saves only then. While a worker installs, WebKit can stop taking new
  ones until the app is closed, and a save can stall or run out of room. The
  three seconds are for the page that brought it: WebKit can leave requests
  unanswered when the worker changes while a page loads. No event in the worker
  waits longer than 30 seconds, because a browser can hold the next worker back
  while this one is busy. (A file already on its way to the page may take
  longer.) It can need the app closed and opened once more when the browser's own
  request for `sw.js` hangs, or when the browser ends the new worker within its
  three seconds. Chromium sometimes puts the change off until the next reload.
- **The start page empties the browser's own cache** of this site
  (`Clear-Site-Data`, in `scripts/security-headers.mjs`). WebKit remembers a
  script that failed offline for as long as the tab is open, and the page would
  stay blank online too. Saved builds and settings are not part of that cache.
  Only Safari 17 and later knows this header; on an older iPad, close the app and
  open it again. **It is temporary:** a page opened from a whole saved build loses
  no scripts, so the header comes out once both nursery iPads run this worker. To
  tell, connect the iPad to a Mac, open RiseLight's page in Safari's Web
  Inspector (the home-screen app and Safari keep separate storage, so look where
  the nursery opens it) and run `await caches.keys()`: it says
  `["riselight-v6"]` and nothing else.
- **Don't change `CACHE_VERSION`** for a new build: open pages would lose their
  files.

**Going back.** Revert the app, but leave `public/sw.js`,
`scripts/offline-files.mjs`, `scripts/security-headers.mjs` and the `generate`
script as they are. Don't republish a deploy from before this worker: it brings
back the one that can lose the saved page's files. After one online reload, an
offline reload was blank every time we tried, or had its light but no bunny when
the app was the same. If it has to be, reload every device online twice, ten
seconds apart: then it was whole every time.

**In an emergency**, when the worker itself does harm and a corrected one isn't
ready: put this in `public/sw.js` in place of what is there and deploy. It is
tested with every change, and has never been deployed. Devices open only online
from then on, each from its next online reload. If that reload stays blank, its
build is no longer on the site: reload once more. A device that doesn't follow:
close the app completely and open it online. The next good `sw.js` simply takes
over again.

```js
// Takes the offline worker off a device. Saves nothing, needs no download, and answers nothing.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.registration.unregister()))
```

## Project structure

```
├── components/        NightLight (kid layer), KidScene, ParentControls, CornerLockHold,
│                      SettingsPanel, ScheduleEditor, HelpPopover, icons
│   └── settings/      SettingsShell (sidebar on iPad, one page at a time on phones),
│                      one component per section, PairingSlot
├── composables/       useNightLight, useSettings, useAmbient, useSoundLevels, useChime, useWakeLock,
│                      useKeepAwake, useWakeAlarm, useOnboarding,
│                      useRoutineAudio, useParentLayer
├── pages/index.vue    template and wiring only
├── utils/             pure logic: routine, override, ramp, settings, alarm, ambient, chime, …
├── public/            manifest, service worker, icons, sounds/ (optional recordings)
├── tests/             vitest suites (engine, component, composable)
└── e2e/               Playwright specs and a static server for the generated build
```

## License

MIT License — feel free to use and modify.
