# Hosting the connection service

Expected cost: $0 (see "Cost"). These steps put the service online and give the site its
address and key. They **turn it on for nobody**: every family's monitor works as
before until a family is listed in `CONNECTION_HOUSEHOLDS`. Direct streaming also
needs it in `DIRECT_HOUSEHOLDS`, and in the iPhone app in `DIRECT_APP_HOUSEHOLDS`
too; leaving LiveKit needs it in `IDLE_HOUSEHOLDS`. That comes later:
[Switching a family on](#switching-a-family-on).

It needs a free Cloudflare account with two-factor sign-in, and a Mac where the
Netlify command line tool is signed in **in its settings file**. By default it now
keeps the sign-in in the Mac's keychain, where the key script can't read it. So
sign in once with:

```
NETLIFY_USE_LEGACY_AUTH_STORAGE=1 netlify login
```

A step below checks that this worked.

## The owner's part

Two things, about five minutes, at the Mac:

1. **Check the plan.** In the [Cloudflare dashboard](https://dash.cloudflare.com),
   open **Manage Account**, **Billing**. There should be no paid subscription and
   no payment method. Add neither.
2. **Approve one page.** Stay signed in to that same account in the Mac's default
   browser. Whoever does the rest runs the sign-in command below, and Cloudflare's
   page for **Wrangler**, its own command line tool, opens. Check that it names the
   right account, then approve. The command waits **2 minutes**, so be at the Mac;
   if it runs out, nothing has changed and it can be run again.

The page asks for the least that should work: see the account, see the user's
name and email, and change Workers scripts, plus staying signed in until the end
of these steps. It does not ask for billing, domains or anything else.

Everything else can be done by someone else at the same Mac, without seeing or
passing on a secret.

## The rest

From an up-to-date `main`, one at a time. The first line opens a shell with the
right Node, because Wrangler does not start on Node 23:

```
npx -y -p node@22 -p npm@11 -c "zsh -f"
cd services/connection
npm ci
npm run send-keys -- --check SITE-NAME
npm run wrangler -- login --use-keyring --scopes account:read user:read workers_scripts:write
npm run wrangler -- whoami
npm run wrangler -- deploy
```

`npm run wrangler --` always uses this package's own Wrangler. Plain `wrangler`
could be another version, and `npx` does not work inside this shell.

- `send-keys -- --check` changes nothing. It says whether Netlify is signed in and
  knows the site. If not, it says what to do.
- `login` opens the approval page. `--use-keyring` keeps the sign-in in the Mac's
  keychain instead of a plain file. It replaces any older Wrangler sign-in.
- `whoami` must list only the intended account. If not, stop and run
  `npm run wrangler -- logout`.
- `deploy` asks, on a new account, to register a **workers.dev** name. It is
  public, so don't use a family name. It then prints the service address, like
  `https://riselight-connection.NAME.workers.dev`.

Then give each side its key, with the Netlify site's name and that address:

```
npm run send-keys -- SITE-NAME https://riselight-connection.NAME.workers.dev
```

This makes a new key pair and hands the public half to Cloudflare, then the
private half and the address to Netlify, for **production only** (deploy previews
use the real database). The private key goes straight to Netlify in one request.
It is not shown, saved here or passed to another program. Netlify stores it as a
secret that can't be read back, for Functions only, and the script checks that.

If it stops, read its last lines. If they say the key **may still be stored**, run
the command they give before anything else, and check in Netlify's site settings
that `CONNECTION_SIGNING_KEY` is gone. Then `send-keys` can be run again.

If the site **was already using** a key or address, a stop can leave it with none.
Nothing changes until its next deploy, so run `send-keys` again, and until it
finishes **don't deploy the site or merge to `main`**. If a deploy does happen, the
service is off and iPads use LiveKit until it is run again and deployed.

Netlify may allow "Functions only" just on paid plans. If it refuses, the script
stops and says so. The owner can then choose to add `--also-builds` to the end of
the command. That lets production builds read the key too, and adds what Netlify
calls the `runtime` scope as well.

Check the service:

```
curl -i https://riselight-connection.NAME.workers.dev/v1/nurseries/00000000-0000-0000-0000-000000000000
```

**401** is right: it runs, and turns strangers away. **503** means it has no
public key; run `send-keys` again. A new address can take a few minutes.

Finish by removing the Cloudflare sign-in from this Mac. The service keeps running:

```
npm run wrangler -- logout
```

Netlify uses the new values from its next production deploy, so the next merge to
`main` is enough. After it, check picture and sound on a phone as usual.

## Cost

Cloudflare's free plan has daily limits (100,000 requests) that start again at
midnight UTC. Past them it refuses requests instead of charging. Buying anything
needs a payment method, so an account without one has nothing to charge. The
service uses the kind of storage the free plan includes. One family uses a small
part of this.

**What is not proven:** Cloudflare doesn't say what happens to connections that
are already open when a limit is reached. They might stay open while nothing new
gets through. That is why an iPad may only trust word that came the whole way
from our server, asked for just before it leaves LiveKit and every 2 minutes
after that, and not merely an open connection. Without it, it goes back to
LiveKit, which costs LiveKit minutes and not monitoring.

Anyone who learns the service's address could use up the daily limit with
requests that are refused. The effect is the same: LiveKit until midnight UTC. An
**optional later step** is a domain of our own on Cloudflare, about $10 to $15 a
year, where a rule can block such requests. Cloudflare doesn't say whether
blocked requests stay out of the daily count, so this is not proven to help.

Netlify counts every call to the site's functions. What the service adds is
listed in [README.md](README.md#what-it-adds-in-netlify-calls).

## Switching a family on

Direct streaming on the home Wi-Fi, for one family. The order matters: the pages may
only connect to the service if a production build saw its address, and each device
keeps the page it has open until it is reloaded.

1. **The service is online**, as above, from a `main` that has the direct streaming
   code, and answers **401** to the check.
2. **The site was built after `send-keys`.** If the last production deploy is older,
   start one. Then this must print the service's host:

   ```
   curl -sI https://SITE-NAME.netlify.app/ | grep -io 'wss://riselight-connection[^ ;]*'
   ```

   If it prints nothing, stop: everything would quietly stay on LiveKit.
3. **Find the family's ID.** In Neon's SQL editor, on the production database (this
   only reads):

   ```
   select household_id, display_name from monitors where removed_at is null order by 1;
   ```

   Don't post it anywhere public.
4. **On Netlify**, in the site's environment variables, set both to that ID, with a
   value for **Production only**, because deploy previews use the real database:
   `CONNECTION_HOUSEHOLDS` and `DIRECT_HOUSEHOLDS`. Several families are separated by
   commas. The second does nothing without the first.
5. **Start a production deploy** and wait until it is live. Changed settings do
   nothing before that.
6. **Reload RiseLight on the iPad first, then on the phone.** Both must use the
   website in the browser. The iPhone app stays on LiveKit until it is
   [switched on too](#the-iphone-app).
7. Open the room on the phone, with both on the home Wi-Fi and no VPN, and listen.
   Pull the internet cable out of the router for a minute, with the Wi-Fi on. **The
   sign:** the sound goes on, and within about 30 seconds the iPad's screen says
   **On the home Wi-Fi only**. It says that only while a phone watches directly and
   LiveKit is out of reach. If the sound stops, the family isn't on: check steps 4 to
   6. With the internet there, nothing on the screens tells the two paths apart.
8. For the first family, go through `docs/phase-1-device-test.html`. If an answer is
   marked serious, switch the family off. One part is
   [still to be done](#follow-up-home-wi-fi-without-internet-on-real-devices).

## Who may use LiveKit

LiveKit costs money for every connected minute. `LIVEKIT_HOUSEHOLDS` names the families that
may use it. Everybody else watches for free on the home Wi-Fi: the iPad and the phones find
each other through this service, picture and sound go straight between them, and our server
never gives them a LiveKit token.

- **Approved** is a family in `LIVEKIT_HOUSEHOLDS` **or** in `CONNECTION_HOUSEHOLDS`. A slip in
  one list is made up for by the other.
- A family that is only in `LIVEKIT_HOUSEHOLDS` needs no other list: it streams directly at
  home, uses LiveKit elsewhere, and its iPads leave LiveKit while nobody watches.
- **While the setting is missing, empty or has no valid ID in it, everybody may use LiveKit,**
  as before there was this rule. A slip never leaves a monitor dark, but it does cost
  LiveKit minutes. Once a day, at 9:00 UTC, the log of the `expire-sitters` function says
  which it is.
- **An ID that is no family of ours is an error in that log, once an hour:** `WRONG ID: 1 of the
  2 listed ... are no family here`. The family it was meant for has no LiveKit then, unless it
  is right in the other list. What the log can't know is a family missing from both lists: so
  compare its number of approved families with yours.

### Not before these two are fixed

- [ ] **A free family's phone whose direct line keeps dropping keeps the database awake.** Each
  drop lets it ask for LiveKit again 5 minutes after it last did, instead of at the moment all
  devices share (`directStopped` in `utils/direct/homeSource.ts` and in the app's `HomePath.swift`).
- [ ] **Alerts are sent by the list alone.** `tellPhones` in `netlify/functions/_lib/notices.ts`
  looks at `NOTICE_HOUSEHOLDS` only. It should ask `noticesOn`, which also knows that a family
  without LiveKit gets no alerts.

### Switching the rule on, in this order

1. Merge and deploy with `LIVEKIT_HOUSEHOLDS` unset. Nothing changes for anybody.
2. Reload RiseLight on every iPad and phone of your own family, and check picture and sound.
3. **Take the live settings away from deploy previews and branch deploys**, above all
   `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`: see [the live site's part](../../docs/test-site.md#the-live-sites-part).
   Previews from before the live and test settings were kept apart use the real database and give
   every family a token. They keep their keys until step 8.
4. Check that your family is in `CONNECTION_HOUSEHOLDS`. Put its ID in `LIVEKIT_HOUSEHOLDS`
   too, for **Production only**.
5. In the daytime, with nobody asleep, start a production deploy. Then check your own family at
   home **and** on mobile data with Wi-Fi off.
   - **If it doesn't play away from home:** remove the setting, deploy again, then reload the
     iPads, then the phones. An iPad also comes back to LiveKit by itself once a phone of
     its family that had been told "home Wi-Fi only" opens the room.
   - **A page that stays open may learn of the change up to an hour later**, just after the next
     full hour: until then its list of rooms needs no database. That is only about what the page
     says and how often it asks. Who gets LiveKit follows the setting at once, with every new
     token. To see it all at once, reload the page.
6. Within an hour or so, look at the log of `expire-sitters`. There must be no `WRONG ID` and no
   `WRONG ENTRY`. After 9:00 UTC, `LiveKit is limited to N approved families` must name the
   number you expect.
7. Link a phone to an iPad that was never used before. It should watch at home, and say where
   watching works when its Wi-Fi is off.
8. Deploys from before the rule still give tokens to everybody, as they have the key. So once all
   has worked for a few days, change the key:
   1. Make a new LiveKit API key. Keep the old one for now.
   2. Set the new one on Netlify, for Production only, and deploy.
   3. Check your own family on mobile data with Wi-Fi off, with the new key. Reload the page
      first, so that it asks for a new token.
   4. Only then delete the old key on LiveKit, in the daytime, after reloading the iPads too.

**After step 8 no deploy from before the new key can be gone back to**, not only those from before
the rule: each deploy keeps the key it was made with, and LiveKit refuses the deleted one. At home
your family would go on, away from home nothing would play. What is left as a way back:

- To give everybody LiveKit again: remove `LIVEKIT_HOUSEHOLDS` and make a **new** deploy.
- To go back to older code: revert it on `main`, which makes a new deploy with the new key.
- If the new key itself doesn't work: make another one, set it and deploy.

Families that were connected through LiveKit before are moved off it within the hour. Their
iPads and phones need a page or app at least as new as the rule. An older page says "Reload this
page to go on watching", an older app "Update RiseLight to go on watching", and a room that was
playing rings as lost. After 30 tries in a day, about a quarter of an hour, an older phone is made
to stop, as it would ask for ever: it then says that it was signed out, the app with a notification
too. Its link stays good, and a reload or an update is all it needs. An older iPad page stops at
once and says so.

### Approving a family

1. Its owner opens **•••**, **People and invitations** on their phone and taps **Copy** beside
   **Family code**, and sends it to you. Only families without LiveKit see it. The code opens
   nothing by itself, but don't post it anywhere public.
2. Add it to `LIVEKIT_HOUSEHOLDS` on Netlify, after a comma, for **Production only**.
3. Start a production deploy. Changed settings do nothing before that. Several families can
   wait for one deploy, as each uses build minutes.
4. They reload RiseLight on the iPad, then on the phones.

To end it, take the code out again and deploy. Their rooms in LiveKit are closed within the
hour.

Not built, as it needs a change to the database: a button that asks for it, and a page where
the owner taps Approve. It would need one table with the family, who asked and when, and when it
was approved and by whom. Our server would then look there as well as in the setting, and no
deploy would be needed. The setting should stay as it is for the owner's own family.

### How many may watch for free

`HOME_FAMILIES_LIMIT`, **10** while it is missing or not a number. They all share the free plans with
your own monitor, and when one of those runs out every family's monitor stops. Counted are
families that aren't approved and whose iPad and phone were both used in the last 30 days.

- At the limit a **new** family can't link its first phone. The phone says so kindly, and the
  invitation stays good. Whoever has linked a phone before goes on as always, and approved
  families are never stopped.
- It is checked when a phone uses an invitation, and again when the iPad approves it. Until
  a new family has a phone or there is a place, its iPad gets no line to the connection service.
- Once a day, at 9:00 UTC, the log of `expire-sitters` says `Free families in the last 30 days:
  4 of 10, 1 of them new this week`. With 3 places or fewer left it is a warning: `NEARLY FULL: 3
  left`, then `FULL`.
- **Somebody could fill the places with made-up families**, as linking needs no account. It looks
  like many new ones in one week. Nobody who watches is stopped by it. To undo it, set
  `HOME_FAMILIES_LIMIT` higher by that many and deploy. They stop counting 30 days after they were
  last used, and then the old number can come back.
- The first to run out is Neon's free plan, at about 10 families by estimate. Look at its
  hours, and at Netlify's function calls, before raising the limit.
- The plain night light asks our server nothing once it is loaded, so the limit never
  touches it.

## Follow-up: home Wi-Fi without internet, on real devices

Skipped in the device test of December 28, 2026. Still to do:

1. Open both rooms on an iPhone on the home Wi-Fi, both **Live**. Unplug the router's
   internet cable and leave the router on. After 1 minute both rooms should still be
   heard, and within 30 seconds the iPads should say **On the home Wi-Fi only**.
2. Plug it back in and wait until those words are gone. Then turn off Wi-Fi on the
   phone: both rooms should come back over mobile data within 30 seconds.

Until then it is unproven on real devices that the monitor survives an internet
outage, that picture and sound really take the home Wi-Fi path, and that the phone can
switch to mobile data. The lab (`lab/README.md`) passed the first two in Chromium, with
LiveKit stopped in place of an unplugged cable. It has no mobile network: there the
phone only went over to LiveKit when the direct path was cut.

Passed on real devices the same day, with two iPads in Safari and an iPhone in Chrome:
both rooms Live with sound at once, resting iPads coming back when a phone opens, the
red message for a lost room while the other plays on, the 2-minute ring on the phone
with the iPads silent, and recovery after reopening. That was with the old watching
screen; the one that replaced it has not been tried on real devices yet.

## The iPhone app

It has a switch of its own, and does nothing new without it. Do this once the family
streams directly in the browser:

1. **Install a version of the app that can do it** on the phones. An older one
   ignores the switch and stays on LiveKit.
2. **Reload RiseLight on the iPad**, once the website is at least as new as the app.
   An iPad with an older page can't send the app its sound and picture apart, so the
   app stays on LiveKit. That includes an iPad that runs RiseLight as an installed
   app: it needs the new version too.
3. **On Netlify**, set `DIRECT_APP_HOUSEHOLDS` to the family's ID, for **Production
   only**, and start a production deploy. The ID must stay in `CONNECTION_HOUSEHOLDS`
   and `DIRECT_HOUSEHOLDS`; without them this one does nothing.
4. **Close the app fully and open it at home.** The first opening still starts with
   LiveKit, which is where the app hears that direct is on. iOS then asks about the
   local network: tap **Allow**.
5. To prove it, unplug the router's internet for a minute and leave the Wi-Fi on. The
   sound goes on. Then go through the steps for a real phone in `CAPACITOR.md`.

To switch only the app off, take the family out of `DIRECT_APP_HOUSEHOLDS`, start a
production deploy and, once it is live, close and open the app on each phone. An app
that stays open goes on until it next needs something from our server, 12 hours at
most.

## Letting its iPads leave LiveKit

Best a few days after the steps above, so that a problem has one possible cause.
Direct streaming isn't needed for it, only `CONNECTION_HOUSEHOLDS`.

1. On Netlify, set `IDLE_HOUSEHOLDS` to the family's ID, for **Production only**,
   and start a production deploy.
2. Once it is live, reload RiseLight on each iPad. Its screen must say **Ready**. In
   Safari that needs Camera and Microphone set to Allow in Website Settings.
3. Leave the iPads alone for 20 minutes, with no phone watching. LiveKit's dashboard
   should then show no one connected, while the phone's room list and the iPad
   still say **Ready**.
4. Open the room on a phone. Picture and sound should come within a few seconds.
   Try each phone, and the iPhone app too.
5. For the first night, keep another way to hear the room. In the morning, open
   it once more.

**To switch it off,** take the family out of `IDLE_HOUSEHOLDS` and start a production
deploy. Every iPad that is away goes back to LiveKit within about 2 minutes of the
deploy being live, with no reload. **In a hurry,** open the room on a phone, or
reload RiseLight on the iPad: either puts it back in LiveKit for at least 15
minutes.

## A sharper picture on the home Wi-Fi

Only for a family that streams directly. LiveKit is never sent more than before. If it
joins while the camera is slowed for the dark, it gets 5 pictures a second for the first
seconds.

1. On Netlify, set `SHARPER_HOUSEHOLDS` to the family's ID, for **Production only**, and
   start a production deploy. The ID must stay in `CONNECTION_HOUSEHOLDS` and
   `DIRECT_HOUSEHOLDS`; without them this one does nothing.
2. Reload RiseLight on the iPad, then on the phones.
3. Open a room at home and turn the phone on its side, or zoom in. After about 20 seconds the
   picture gets sharper, if no other phone watches or listens. In the dark it gets lighter
   after about half a minute, and moves less smoothly.
4. For the first nights, feel the iPad in the morning, and look whether it stayed charged.

**To switch it off,** take the family out of `SHARPER_HOUSEHOLDS`, start a production
deploy, and reload RiseLight on the iPad once it is live.

## Telling phones of sound and movement (not switched on yet)

Nothing can be switched on for this yet. When it can, the order matters. An iPad may
then be out of LiveKit with a microphone that doesn't work, and it is our server that
tells phones so:

1. Update this service first, then the site. Then reload RiseLight on every iPad of the
   family, and only then list it in `NOTICE_HOUSEHOLDS` and let its phones choose. A page
   from before iPads could report trouble says nothing of it, and our server never asks
   such a page to listen: until its reload, that room sends no alerts. Reload the iPads
   once more after listing the family, while nobody watches: a page that connected before
   that has to connect again for the first choice, and waits with it while somebody watches.
2. Before the **site** goes back to a version from before iPads could report trouble,
   switch off [leaving LiveKit](#letting-its-ipads-leave-livekit) and wait until the
   iPads are back in LiveKit. An iPad with the newer page and this service would go on
   reporting, but the older site ignores it, and phones would read **Ready** for a room
   that can't be heard. In LiveKit even an older site reads it.
3. The **service** may go back alone: an iPad with trouble then goes back to LiveKit.

Before a family relies on it, try on a real iPad, with an iPhone that has chosen alerts:

- **A talk, then crying.** Talk to the room from a phone for half a minute and close the
  room there. No alert may come of the voice. Then play crying beside the iPad: the alert
  has to come, though the room's sound is learned afresh for about ten seconds first.
- **A volume change during crying.** While crying plays, turn the iPad's own sound up from
  a phone and close the room there. The alert has to come for the crying. Then stop the
  crying and turn the sound up again: no alert may come of the iPad's own sound.
- **Crying that goes on.** With nobody watching, alerts come at once, after 5 and 10
  minutes, and then every 15.

To switch it off, choose **Off** for every room on the family's phones first. Their iPads
stop listening within moments; check that the sign is gone. Then take the family out of
`NOTICE_HOUSEHOLDS` and start a production deploy. Where that isn't possible, reload
RiseLight on its iPads once the deploy is live: until then they go on listening, for up
to a day.

## Switching a family off

If its iPads may leave LiveKit, switch that off first, as above, and wait until
opening the room shows picture and sound.

The rest is in two stages, so that nobody's access is changed unnoticed while a
direct stream is still going. Netlify only uses a changed setting from its next
production deploy.

**First, direct streaming:**

1. On Netlify, take the family out of `DIRECT_HOUSEHOLDS` **only** (this also ends
   it in the iPhone app), and start a production deploy.
2. Once it is live, reload RiseLight on the iPad, then on the phones. The first
   ends any direct stream at once, and the phones go to LiveKit. Without the reload
   a stream ends within about an hour, when the iPad next asks our server. An iPad
   that can't reach our server can go on for up to 12 hours.
3. Check picture and sound on a phone.

This is all it takes to switch off only direct streaming. **In a hurry,** turn
Wi-Fi off on the phone: it uses LiveKit over mobile data at once.

**Then, the service:**

4. Open the live view on a phone and leave it open. This calls the iPad back to
   LiveKit. Wait until there is picture and sound.
5. Take the family out of `CONNECTION_HOUSEHOLDS` too, and start a production
   deploy.
6. Once it is live, reload RiseLight on the iPad, which ends its connection to the
   service. Then check picture and sound on the phone.

## Going back to an earlier version

**The site:** switch every family off first, as above, then go back. An earlier
version may not tell the service when someone loses access, or phones that an iPad out
of LiveKit [can't hear its room](#telling-phones-of-sound-and-movement-not-switched-on-yet).
If it can't wait, go back at once and then reload RiseLight on every iPad.

**The service:** switch every family off first too, check out the earlier commit
and run `npm run wrangler -- deploy` from it. Don't use `wrangler rollback`: a
version includes its keys, so it could bring back ones that were deleted.

## Changing the keys

Families can stay switched on. The service accepts every public half it has, so
the old and the new key both work during the change:

1. Sign in as above, and run `send-keys` again. It gives the service the new half
   first, then Netlify. The site goes on using the old one. If it stops, run it
   again before any deploy.
2. Start a production deploy of the site. From then on it uses the new one. Direct
   streams may use LiveKit for a while, and iPads that are out of LiveKit go back
   to it once.
3. At least 12 hours later, delete the old public half with the command that
   `send-keys` printed. `npm run wrangler -- secret list` shows what is there; the
   names end in the date and time they were made.
4. Check picture and sound, then `npm run wrangler -- logout`.

**If the private key may have been seen,** don't wait: do steps 1 and 3 at once,
then step 2. Until the deploy is live, iPads use LiveKit. Afterwards, reload
RiseLight on every iPad and phone.

## Undoing all of it

Switch every family off first, as above. Then, in any order:

```
netlify env:unset CONNECTION_SERVICE_URL --site SITE-NAME
netlify env:unset CONNECTION_SIGNING_KEY --site SITE-NAME
npm run wrangler -- delete
npm run wrangler -- logout
```

The two `npm` commands run in the same shell and folder as above, after signing
in again. `delete` removes the service and everything it stored.

Netlify forgets the values at its next deploy. Without the service, the site
behaves as it did before. The Cloudflare account can stay, unused, or its owner
can delete it from the dashboard.
