# The test copy

A second RiseLight with made-up families, to try a change on before it goes live. It has
its own database, keys and connection service, and no LiveKit. It costs nothing.

| What | Where | Cost |
|---|---|---|
| A project for the database | Neon | Free, no card. [Each project has its own 100 compute hours a month](https://neon.com/faqs/free-plan-limits-and-quotas), so it can't use up the live site's. A branch of the live project would: [all computes of a project count together](https://neon.com/docs/introduction/plans) |
| A project without a repository | Netlify | Free, on the older free plan that the live site is on. [125,000 function calls a month for each site](https://docs.netlify.com/manage/billing/billing-for-legacy-plans/legacy-pricing-plans/). It is built on a Mac, and [Netlify runs no build for such a deploy](https://docs.netlify.com/deploy/create-deploys/), so it should use none of the 300 build minutes: look at the usage page after the first one |
| A Worker, `riselight-connection-test` | Cloudflare | Free. It shares [the account's 100,000 requests a day](https://developers.cloudflare.com/workers/platform/limits/) with the live one, and uses a tiny part. See [the limits it shares](#limits-it-shares-with-the-live-site) |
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

### What it can't see

- **`CONNECTION_SIGNING_KEY`** has no mark. The live one on a test copy reaches nothing, as the address
  next to it must be the test one, which doesn't know that key.
- **The keys for signing in and for notifications** have none either: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`,
  `APPLE_SERVICES_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY`, `APPLE_PUSH_KEY` and
  `APPLE_PUSH_KEY_ID`. A test copy needs none of them. `send` refuses them, in the file or in the project. Never copy them.
- **A database called `riselight_test` inside the live Neon project** passes as a test database. It holds no
  live data, but it uses the live site's hours, and its user can usually open the live database too. So never make one there.
- **A build sees only what Netlify shows it.** A variable limited to **Functions** (a paid plan's option) is
  invisible to it, so a wrong value there doesn't stop the build. On a preview nothing is lost: the functions refuse. On the
  live site with `RISELIGHT_SITE=live` a test value would then go online, and every function would answer 503 until
  the value is put right and deployed. On the free plan builds see every variable.

## The live site's part

1. **Netlify**, the live project, **Project configuration**, **Developer settings**, **Continuous deployment**:
   - **Branches and deploy contexts**: no Deploy Previews, and branch deploys for no branch.
   - **Untrusted deploys policy**: **Require approval**. It is the default, and the second lock should somebody
     switch previews on.
2. Every variable there has a value for **Production** only.
3. Later, by day, in the live project under **Environment variables**, look at each of these first: `DATABASE_URL`,
   `CREDENTIAL_PEPPER` and any that starts with it, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `CONNECTION_SERVICE_URL`.
   - Its value is under **Production**, and no other context has one.
   - Its scopes are all, or include **Builds**. `CONNECTION_SIGNING_KEY` may be for Functions only: the guard doesn't look at it.

   Then set `RISELIGHT_SITE` to `live`, for **Production only** and with Builds and Functions among its scopes, and deploy. If that build
   fails, the site stays as it was: read which setting it names. To undo it, delete the variable and deploy.

A stranger's pull request then starts nothing at Netlify. On GitHub it runs the checks, which have no
keys. The test copy isn't connected to the repository, so nothing there can be started from it.

## Making it

With the owner's OK. Do all of it in one Terminal window, and begin with:

```
export NETLIFY_USE_LEGACY_AUTH_STORAGE=1
```

Without it `netlify` asks to move the sign-in to the keychain, with Yes as the answer, and `send` and `deploy` can't
read it there. If it did: `netlify login --new`.

1. `npm run test-site -- settings` makes `.env.test-site.local`, with new keys. Git ignores it. It is the only copy, and goes
   with the folder: put one into the password manager once it is filled in.
2. **Neon:** create a new **project** (not a branch). In its SQL editor run `create database riselight_test;`.
   Copy the **pooled** connection string for that database into `DATABASE_URL` in the file.
3. **Cloudflare:** run only these lines. The block in HOSTING.md that they come from also deploys the live service.

   ```
   npx -y -p node@22 -p npm@11 -c "zsh -f"
   cd services/connection
   npm ci
   npm run wrangler -- login --use-keyring --scopes account:read user:read workers_scripts:write
   npm run wrangler -- whoami
   ```

   `whoami` must list only the intended account. Then:

   ```
   npm run deploy:test
   sed -n 's/^CONNECTION_PUBLIC_KEY=//p' ../../.env.test-site.local | npm run --silent wrangler -- secret put CONNECTION_PUBLIC_KEY --name riselight-connection-test
   ```

   Without `--name` such a command changes the live service. Put the address that `deploy:test` printed into
   `CONNECTION_SERVICE_URL` in the file, sign out with `npm run wrangler -- logout`, and go back with `exit`.
4. `npm run test-site -- fill`
5. **Netlify:** `PROJECT` is `riselight-test`, or `riselight-test-` and something that says nothing about the family.

   ```
   netlify login
   netlify sites:create --name PROJECT --disable-linking
   npm run test-site -- send PROJECT
   ```

   Connect no repository.

   **Never use `netlify env:import` or `netlify env:set` for this.** In a folder that is linked to the live project, and without
   `--site`, they replace the live site's keys, `CREDENTIAL_PEPPER` included: with the next deploy every device would be unlinked.
   `env:import` also prints every key. `send` prints names only, and refuses unless the project is called `riselight-test…`, has no
   repository, and has nothing but test settings already. It ends with an error if a single setting didn't arrive.
6. `npx playwright install chromium`, once on each Mac: `check` and `open` use that browser.
7. Deploy it, as below. After the first time, open the project's main address, `https://PROJECT.netlify.app`: it must show
   Netlify's "not found" page, and no RiseLight. If RiseLight is there, the deploy was published: delete the project and say so.

## Using it

```
npm run test-site -- build
npm run test-site -- deploy PROJECT
npm run test-site -- check https://test--PROJECT.netlify.app --old https://LIVE-SITE.netlify.app
```

**Never add `--prod`, and never run `netlify deploy` yourself.** In a folder that is linked to the live project, and without
`--site`, `netlify deploy --prod` puts the test copy in front of the families. Netlify's tool suggests just that after each
deploy, so `deploy` doesn't show what it says.

`deploy` looks at the project as `send` does, and never publishes: so the job that runs every 5 minutes stays
off, and the database asleep. After a change in `.env.test-site.local`, run `send` and `deploy` again.

`check` takes about a minute, makes no sound, and ends with **All right.** It looks whether made-up
devices get their own rooms and no others, no page names the live site, every page opens, a parent's phone shows its rooms, the
night light lights, and a page of the older build survives the update, offline before and after it.
`--old` is the build that iPads have now: the live site's address, of which it only reads the public pages, or the
folder of an older build. It does not try pictures, sound, a real iPad, or whether the connection service knows
the key: for that, link a real iPad and a phone there once.

To look around: `npm run test-site -- open https://test--PROJECT.netlify.app owner`. Instead of
`owner`: `admin`, `sitter`, `moon-ipad`, `star-ipad` (off for days), `other`, `cloud-ipad`, or `invitation`. A real iPad or phone can set up a family of its own there.

**A new migration** goes there first: `npm run test-site -- migrate` applies it to the families that are there.
Deploy, check, and only then run `db:migrate` on the live database.

**Replacing `CREDENTIAL_PEPPER`** can be rehearsed there once [#106](https://github.com/kool-hercules/RiseLight/pull/106)
is in. The test copy starts with the plain `test-…` key that `settings` makes, never with a `test-rlkey_…` one: `fill` can't make
devices for that kind yet, and stops. Make the new key with #106's `npm run new-credential-key -- --test`. It starts with
`test-rlkey_`; a live key never does. Put it into the file as `CREDENTIAL_PEPPER_NEXT`, then set
`CREDENTIAL_PEPPER_USE_NEXT` to `1`, or leave that line out: nothing else is allowed. The made-up devices keep
their secrets, as real ones do, so `check` has to pass after every step. `fill` and `reset` refuse until the first key is
back alone.

**When it is worth it:** for a change to the database, the functions, `public/sw.js`, the build,
`netlify.toml`, the security headers or the connection service. Not for words, looks or tests: CI
covers those. Several changes can share one. A preview built by Netlify is never needed, so the build minutes stay for the live site.

## Limits it shares with the live site

The live site is on Netlify's older free plan. Nothing is charged on any of these plans: beyond a limit, things stop.

| | Limit | Shared? | Beyond it |
|---|---|---|---|
| Netlify, function calls | [125,000 a month for each site](https://docs.netlify.com/manage/billing/billing-for-legacy-plans/legacy-pricing-plans/) | No, but see the last column | [All sites of the account are paused](https://docs.netlify.com/manage/billing/billing-for-legacy-plans/billing-faq-for-legacy-plans/) |
| Netlify, traffic | 100 GB a month, a hard limit | **Yes, by the whole team** | All sites are paused, **the live one too** |
| Netlify, build minutes | 300 a month | Yes | No more builds. Sites stay online |
| Cloudflare, requests | 100,000 a day | Yes, by the account | Refused until midnight UTC |
| Cloudflare, [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) | A day: 100,000 requests, 13,000 GB-s, 5 million rows read, 100,000 written. 5 GB stored | Yes: the rows by the account, for the rest Cloudflare doesn't say | They fail until midnight UTC |
| Neon | 100 compute hours a month for each project | No | Only the test database stops |

So never run a load test there. When Cloudflare's limit is reached, families with LiveKit go on with that, but families
that watch on the home Wi-Fi alone can't start watching until midnight UTC.

## Starting over, and throwing it away

- `npm run test-site -- fill` puts the made-up families back as they were. Do it too when the invitation
  has run out, a week after the last time. Pages may show the old state for up to 15 minutes.
- `npm run test-site -- reset` empties the database first. It can only empty one called `riselight_test`.
- To throw it away, check each name twice: delete the Neon project, the Netlify project, and the Worker
  (`npm run wrangler -- delete --name riselight-connection-test`). Then delete `.env.test-site.local`.
