# Hosting the connection service

Expected cost: $0. These steps put the service online and give the site its
address and key. They **turn it on for nobody**: every family's monitor works as
before until a family is listed in `CONNECTION_HOUSEHOLDS`. That comes later,
with its own steps; don't add it yet.

It needs a free Cloudflare account with two-factor sign-in, and a Mac where the
Netlify command line tool is signed in (`netlify status`).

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
npm run wrangler -- login --use-keyring --scopes account:read user:read workers_scripts:write
npm run wrangler -- whoami
npm run wrangler -- deploy
```

`npm run wrangler --` always uses this package's own Wrangler. Plain `wrangler`
could be another version, and `npx` does not work inside this shell.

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

This makes a new key pair and hands the public half to Cloudflare, and the
private half and the address to Netlify, for **production only** (deploy previews
use the real database). The private key goes straight to Netlify in one request.
It is not shown, saved here or passed to another program. Netlify stores it as a
secret that can't be read back, for Functions only.

Netlify may allow "Functions only" just on paid plans. If it refuses, the script
stops without storing the key and says so. The owner can then choose to add
`--also-builds` to the end of the command, which lets production builds read the
key too.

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

Cloudflare's free plan stops at its daily limits (100,000 requests) instead of
charging for more, and starts again at midnight UTC. Buying anything needs a
payment method, so an account without one has nothing to charge. The service
uses the kind of storage the free plan includes. When it stops, iPads use LiveKit
as they do today.

## Undoing all of it

While no family is switched on, in any order:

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

To replace the keys, for example if the private one may have been seen, sign in
and run `send-keys` again, then redeploy the site. Do this only while no family
is switched on.
