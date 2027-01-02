# The test copy

A second RiseLight with made-up families, to try a change on before it goes live. It has
its own database, keys and connection service, and no LiveKit. It costs nothing.

| What | Where | Cost |
|---|---|---|
| A project for the database | Neon | Free, no card. [Each project has its own 100 compute hours a month](https://neon.com/faqs/free-plan-limits-and-quotas), so it can't use up the live site's. A branch of the live project would: [all computes of a project count together](https://neon.com/docs/introduction/plans) |
| A project without a repository | Netlify | Free. [125,000 function calls a month for each site](https://docs.netlify.com/manage/billing/billing-for-legacy-plans/legacy-pricing-plans/). It is built on a Mac, and [Netlify runs no build for such a deploy](https://docs.netlify.com/deploy/create-deploys/), so it should use none of the 300 build minutes: look at the usage page after the first one |
| A Worker, `riselight-connection-test` | Cloudflare | Free. It shares [the account's 100,000 requests a day](https://developers.cloudflare.com/workers/platform/limits/) with the live one, and uses a tiny part |
| Nothing | LiveKit | A second free project would be free, but [free projects share one allowance](https://docs.livekit.io/deploy/admin/quotas-and-limits/), so testing could use up the live site's 5,000 minutes. One with its own minutes starts at [$50 a month](https://livekit.com/pricing) |

Without LiveKit, rooms can be watched on the same Wi-Fi only, and only once
[#103](https://github.com/kool-hercules/RiseLight/pull/103) is in. Until then everything but
watching works. Watching from elsewhere can't be tried here at all.

Don't set up your own nursery there, and use no real names.

## What keeps the two apart

`scripts/lib/settings-guard.mjs`. Every test value shows that it is one: the database is called
`riselight_test`, the secrets start with `test-`, LiveKit's address ends in `.invalid`.

- **Previews, branch deploys and local runs** refuse anything else, whatever it is. The build stops, and every
  function answers 503 before it reaches anything.
- **The live site** refuses test values once `RISELIGHT_SITE` is `live`. Its build stops, and the
  deploy before it stays online. Until then it only says so in the log.
- **In doubt it counts as the live site, and runs.** Nothing but a value that is plainly a test
  value can stop it.

The log names the setting, never its value.

`CONNECTION_SIGNING_KEY` can't be told apart this way. The live one on a test copy reaches nothing, as the address next
to it must be the test one, which doesn't know that key. Still, never copy it.

## The live site's part

1. **Netlify**, the live project, **Project configuration**, **Developer settings**, **Continuous deployment**:
   - **Branches and deploy contexts**: no Deploy Previews, and branch deploys for no branch.
   - **Untrusted deploys policy**: **Require approval**. It is the default, and the second lock should somebody
     switch previews on.
2. Every variable there has a value for **Production** only.
3. Later, by day: set `RISELIGHT_SITE` to `live`, for **Production only**, and deploy. If that build
   fails, the site stays as it was: read which setting it names. To undo it, delete the variable and deploy.

A stranger's pull request then starts nothing at Netlify. On GitHub it runs the checks, which have no
keys. The test copy isn't connected to the repository, so nothing there can be started from it.

## Making it

With the owner's OK. `PROJECT` is a name that says nothing about the family.

1. `npm run test-site -- settings` makes `.env.test-site.local`, with new keys. Git ignores it. Keep it: it is the only copy.
2. **Neon:** create a new **project** (not a branch). In its SQL editor run `create database riselight_test;`.
   Copy the **pooled** connection string for that database into `DATABASE_URL` in the file.
3. **Cloudflare:** sign in as in [HOSTING.md](../services/connection/HOSTING.md#the-rest), in the shell it
   opens in `services/connection`. Then:

   ```
   npm run deploy:test
   sed -n 's/^CONNECTION_PUBLIC_KEY=//p' ../../.env.test-site.local | npm run --silent wrangler -- secret put CONNECTION_PUBLIC_KEY --name riselight-connection-test
   ```

   Without `--name` such a command changes the live service. Put the address that `deploy:test` printed into `CONNECTION_SERVICE_URL`, and sign out again.
4. `npm run test-site -- fill`
5. **Netlify:**

   ```
   netlify sites:create --name PROJECT --disable-linking
   netlify env:import .env.test-site.local --site PROJECT
   ```

   Connect no repository.
6. Deploy it, as below.

## Using it

```
npm run test-site -- build
netlify deploy --no-build --dir .output/public --functions netlify/functions --alias test --site PROJECT
npm run test-site -- check https://test--PROJECT.netlify.app --old https://LIVE-SITE.netlify.app
```

Never add `--prod`. Without it the job that runs every 5 minutes stays off, and the database asleep.

`check` takes about a minute, makes no sound, and ends with **All right.** It looks whether made-up
devices get their own rooms and no others, every page opens, a parent's phone shows its rooms, the
night light lights, and a page of the older build survives the update, offline before and after it.
`--old` is the build that iPads have now: the live site's address, of which it only reads the public pages, or the
folder of an older build. It does not try pictures, sound, a real iPad, or whether the connection service knows
the key: for that, link a real iPad and a phone there once.

To look around: `npm run test-site -- open https://test--PROJECT.netlify.app owner`. Instead of
`owner`: `admin`, `sitter`, `moon-ipad`, `star-ipad` (off for days), `other`, `cloud-ipad`, or `invitation`. A real iPad or phone can set up a family of its own there.

**A new migration** goes there first: `npm run test-site -- migrate` applies it to the families that are there.
Deploy, check, and only then run `db:migrate` on the live database.

**When it is worth it:** for a change to the database, the functions, `public/sw.js`, the build,
`netlify.toml`, the security headers or the connection service. Not for words, looks or tests: CI
covers those. Several changes can share one. A preview built by Netlify is never needed, so the build minutes stay for the live site.

## Starting over, and throwing it away

- `npm run test-site -- fill` puts the made-up families back as they were. Do it too when the invitation
  has run out, a week after the last time. Pages may show the old state for up to 15 minutes.
- `npm run test-site -- reset` empties the database first. It can only empty one called `riselight_test`.
- To throw it away, check each name twice: delete the Neon project, the Netlify project, and the Worker
  (`npm run wrangler -- delete --name riselight-connection-test`). Then delete `.env.test-site.local`.
