# Setting up and testing the media server

> **Paused on 24 December 2026.** No server was created and nothing here costs money. The live app still uses LiveKit Cloud.
>
> **Done:** the server setup (`server.sh`, `bootstrap.sh`), tested on a local Ubuntu machine but never on DigitalOcean;
> the `LIVEKIT_EXTRA_ORIGINS` change, on this branch only; and the test copy, with its own
> migrated database (it holds one made-up nursery) and an unpublished draft of the site that has a placeholder media server address.
>
> **Left:** a DigitalOcean payment method, the server, the UptimeRobot phone app, a domain, finding Netlify's
> function-call count, the night test, the rehearsal, and
> [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29) on the nursery iPad.
>
> **First step on resuming:** bring in `main`, run the tests, and check that the prices and the pinned versions in
> `infra/livekit/compose.yaml` are still current. Then add the payment method, and with the owner at the Mac run
> `infra/livekit/server.sh login`, then `create` (part 2).

What to do before the app moves to its own server. Costs, measurements and the
reasons are in [self-hosted-livekit.md](self-hosted-livekit.md).
**Nothing here touches the live app.** Switching it needs its own yes from the owner.

## 1. What the owner clicks

Nobody needs to send a password, card number, code or key in chat. The owner
signs in on their own Mac; the tools use that sign-in.

**DigitalOcean (the server, $6 a month)**

1. Sign in at cloud.digitalocean.com, in Chrome on the Mac.
2. Left menu: **Billing**, then **Add Payment Method**. Enter the card and save. Skip offers for credits, backups or support plans.
3. Later, a page titled **"doctl is requesting permission to access your account"**
   opens. Check it lists only: account, actions, image, regions and sizes (read);
   droplet, ssh_key and tag (create, read); firewall (create, read, update). The team is
   **My Team**. Click **Authorize**. It can't delete anything or see billing. The page is
   valid for five minutes, so be at the Mac for it.

**UptimeRobot (the alarm if the server stops, free)**

1. On the phone, install **UptimeRobot** from the App Store and sign in with the same account.
2. Allow notifications. In iPhone Settings > Notifications > UptimeRobot, turn on **Time Sensitive** if it is offered. If a Sleep or Do Not Disturb focus is used at night, add UptimeRobot to the apps it lets through.
3. Stay signed in at dashboard.uptimerobot.com in Chrome on the Mac.

**The domain (free if one is already owned, otherwise about $12 a year)**

1. Pick a domain. It will be visible to anyone who looks at the app's network traffic, so avoid a family name.
2. Where the domain is managed, open **DNS** and add two records of type **A**: `live` and `turn`, both with the server's address (we'll send it).

**Neon (an empty database for the test copy, free)**

1. When a browser page asks to let the **Neon CLI** in, approve it.

**Netlify (the test copy of the site)**

1. Nothing to click if the Mac's Netlify CLI is already signed in. Only a yes, see part 3.

## 2. Create the server

```sh
brew install doctl
infra/livekit/server.sh login          # opens the browser
infra/livekit/server.sh create         # about five minutes
```

Then, once DNS points at it: `infra/livekit/server.sh names live.<domain> turn.<domain>`.

Until there is a domain it uses `live.<address>.sslip.io`, a free name that
leads to the address written in it and can have a real certificate. For testing only:
it depends on someone else's free service, and the certificate limit may be shared with its other users.

Add an UptimeRobot monitor: HTTP(s), `https://live.<domain>/`, every 5 minutes,
**Push** ticked. Prove it: `server.sh ssh 'cd /opt/riselight-livekit && docker compose stop livekit'`,
wait for the phone, then `docker compose up -d --wait` the same way and wait for the all-clear.

## 3. The test copy of the site

A second Netlify site with its own empty Neon database. Never a Neon branch or
copy of the live database: those hold real family data.

Neon gives each project its own allowance, so the test one can't use up the live one's.
Netlify's (100 GB, 300 build minutes and 125,000 function calls a month) is **shared by every
site in the account**, so:

- The test site isn't connected to GitHub, and is built on the Mac. It deploys only when someone runs the command, and uses no build minutes.
- Look at **Usage & billing** before and after each session. Stop if testing has added more than 25% of any monthly allowance, or if total use of any allowance, live site included, reaches 75%.
- That page doesn't show function calls. Find where they are counted before publishing the test site; until then use draft deploys only (`netlify deploy` without `--prod`).
- Between sessions, stop the five-minute sweep (about 9,000 calls a month) by taking the published site down.

Setup, in an empty folder with its own clone, so the live site's link is never in reach:

```sh
umask 077
npx neon login
npx neon projects create --name riselight-test --region-id aws-us-east-2 --pg-version 18   # as live
netlify sites:create --name <test name> --account-slug <account> --disable-linking   # not connected to GitHub
export NETLIFY_SITE_ID=<the new site's id>                           # every command below uses this
infra/livekit/server.sh app-keys test.env
# Add to test.env, without printing them: DATABASE_URL (from `npx neon connection-string
# --project-id <new project> --pooled`) and CREDENTIAL_PEPPER (from `openssl rand -base64 48`).
```

Before anything else, prove the database is the empty one: it must have **no
tables** (`select count(*) from information_schema.tables where table_schema = 'public'` gives 0). Stop if not.
Also run `netlify status`: it must name the *test* site, because `env:import` writes to whichever site it shows.
Then `npm run db:migrate`, `netlify env:import test.env > /dev/null` (it would print the values),
`netlify deploy --prod --site "$NETLIFY_SITE_ID"`, and delete `test.env`.

`--prod` publishes to the *test* site. Check the site name it prints. It is needed because the five-minute sweep only runs on published sites.

## 4. The night test

On the test copy, one spare iPad as the nursery and two phones. **The usual baby
monitor stays on and is the one relied on.**

**Evening, about 30 minutes**

| Check | Good |
|---|---|
| Watch and listen on home Wi-Fi, 5 tries | Picture within 4 s every time |
| The same on cellular, Wi-Fi off | Same |
| Leave home Wi-Fi for cellular while listening | Sound back within 15 s |
| A network that blocks most traffic (office, hotel, or a guest network allowing only port 443) | Picture within 6 s |
| Remove a test phone | Cut off within 5 s; everyone else hears again within 15 s |
| Restart the server's LiveKit, then crash it (`kill -9`) | Sound back within 15 s, without the alarm (needs [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29)) |

**Overnight, at least 8 hours**

- Nursery on, one phone locked and listening on a charger, one phone opened now and then.
- Play a quiet sound near the nursery every 30 minutes. It must be heard each time.
- Every minute, log the server's health, memory, CPU and traffic.

**Passes if:** no gap over 30 s, no alarm without a real cause, no missed
sound, memory steady (under 700 MB, not climbing hour after hour), CPU under 50%, no LiveKit
restart nobody asked for, and the phones' batteries drain as they do today. Any
failure: fix it and repeat the whole night. Do two passing nights, one of them with the daytime
security update in between.

## 5. Rehearse the switch and the way back

On the test copy only. LiveKit's free allowance is shared by all of a person's free
projects, so a LiveKit Cloud test project could use up the live app's. The "old" side
is instead a second LiveKit on the same server, under its own name, keys and
ports.

**Not rehearsed: the step off LiveKit Cloud itself.** Deleting the rooms there, how
fast people leave it, and going back to it are first done for real on the day of the switch.

1. Start on the old side: `LIVEKIT_URL` and keys of the second LiveKit, and both
   addresses in `LIVEKIT_EXTRA_ORIGINS`. Deploy. Open the nursery and two phones, on web and in the app.
2. Leave the nursery page open. **Do not reload it from here on.** Note the time.
3. **Switch:** import the new server's three settings, deploy, then delete the old
   rooms (`lk room list`, `lk room delete <name>`). Time from the deletion until every device has sound.
4. Check: the server's room list shows the nursery and both phones; the old side's list is empty; removing a phone works.
5. Skip the room deletion once, on purpose, and see that a phone that reconnects can't find the nursery. That proves why the step matters.
6. **Way back:** import the old settings, deploy, delete the rooms on the new server. Time it.
7. **Way back with the server dead:** stop the server first, then only change the settings and deploy.

**Passes if:** no page needed a reload, every device had sound within a minute of
each room deletion, and the way back took under 10 minutes start to finish. Write the times down here.

## 6. Ready to switch the live app

- [ ] The crash fix, [pull request 29](https://github.com/kool-hercules/RiseLight/pull/29), is merged and deployed to the live site
- [ ] A new TestFlight build that includes it is installed and open on the nursery iPad, and its build number was checked there. Without it a server crash can leave the nursery silent, so **don't switch**
- [ ] The live site was deployed with `LIVEKIT_EXTRA_ORIGINS`, and every web page reopened since
- [ ] Two passing nights, and the rehearsal passed
- [ ] The alarm reached the owner's phone at night, with their usual sleep settings on
- [ ] The owner knows that leaving LiveKit Cloud itself was not rehearsed
- [ ] The owner said yes to switching
