# The keys, and how each is replaced

Netlify uses a changed setting only from its next production deploy. "Deploy" below
means: start one, and wait until it is live. Never post a key anywhere, and never put
one in a file here.

Lines that start with `npm` are typed in **Terminal** on a Mac (Applications > Utilities).
They need the RiseLight folder and [Node](https://nodejs.org) 20 or newer, and nothing else. In
a new Terminal window, type `cd` and a space, drag the RiseLight folder from Finder into
the window, and press Return. `npm --version` must then answer with a number. Lines in a
`sql` box go into Neon's SQL editor, on the live database.

| Key | If it is wrong or gone | How it is replaced |
|---|---|---|
| `CREDENTIAL_PEPPER` | No device gets in. Open views go on, and everything keeps trying | [In three steps](#a-planned-replacement), nobody is linked again |
| `LIVEKIT_API_KEY` and `_SECRET` | No new view through LiveKit | [New pair first](#livekit) |
| `CONNECTION_SIGNING_KEY` | iPads stay in LiveKit, nothing is direct | [`send-keys`](../services/connection/HOSTING.md#changing-the-keys), with the old one still accepted |
| `DATABASE_URL` | No device gets in. Open views go on | [By day](#the-database) |
| `APPLE_PUSH_KEY` and `_ID` | No notices of sound or movement | [New key first](#apples-push-key) |
| `GOOGLE_CLIENT_SECRET`, `APPLE_PRIVATE_KEY` | No signing in to link a phone. Watching doesn't need it | New one at Google or Apple, set it, deploy, delete the old one |

## The key behind every device's link

Each phone and iPad has a secret of its own. The database has only a hash of it, made
with `CREDENTIAL_PEPPER`. Only the device can show its secret, so its hash is made anew
when it calls. Nothing changes on the device, and nobody has to do anything there.

**Whatever is in `CREDENTIAL_PEPPER` today goes on working**, however it was made. Only a
key that replaces it has to come from `npm run new-credential-key`.

Three settings belong to it. Give all of them the same scope and deploy contexts that
`CREDENTIAL_PEPPER` has.

| Setting | |
|---|---|
| `CREDENTIAL_PEPPER` | The key |
| `CREDENTIAL_PEPPER_NEXT` | A second one that is accepted too. Empty otherwise |
| `CREDENTIAL_PEPPER_USE_NEXT` | `1`: the second one is in use, and devices move to it. Empty otherwise |

### Check your copy, today

If the only copy is in Netlify and is marked as secret there, nobody can read it again.
Copy the key from your password manager, then:

```
npm run check-credential-key
```

It reads the clipboard and never shows the key. For the first key it says a number, which
must be the one that Neon's SQL editor shows:

```sql
select hits from api_rate_limits where key = 'credential-key:first';
```

That is empty until a device that was linked at least a day before has called the version of
RiseLight that came with this page. Open RiseLight on your phone once, then ask again.

For a key made by `new-credential-key` it says a mark, which is in the list
[below](#how-far-is-it). If they differ, it isn't the key in use: look for the right
one before you change anything. If you are sure that it is, see
[a wrong number](#a-wrong-number).

### A planned replacement

By day, with an hour and a half for the first two steps. Leave **65 minutes** between two
deploys: what a phone was told by the last one counts for up to an hour. Sooner, a phone that is
removed meanwhile could go on hearing how the iPads are, though never see or hear the room.

1. **Let the server know the new key.** Make one:

   ```
   npm run new-credential-key
   ```

   Go on only if it says "The new key is on the clipboard". Paste it into your password
   manager, beside the old one, which you keep. Note the mark that it says: the log and the
   list below call the key by it. In Netlify, set `CREDENTIAL_PEPPER_NEXT` to it. Deploy. Nothing moves yet. Don't skip
   this: while a deploy goes live, a device may get answers from the new and the last
   one, and both must know it.
2. **Use it.** Set `CREDENTIAL_PEPPER_USE_NEXT` to `1`. Deploy. Every device moves with
   its next call. A phone calls when RiseLight is opened. An iPad that streams may not call for
   hours: reload RiseLight on it. Open each room once and check picture and sound. If you
   use signing in with Google, sign in with it once right away, while going back is easy.
3. **Retire the old key**, once [nothing needs it](#how-far-is-it). There is no hurry: if it
   goes too early, a device that is still on it and wasn't seen for 30 days is refused, and
   has to be linked again unless you put the old key back. In this order: set
   `CREDENTIAL_PEPPER` to the new key, then delete `CREDENTIAL_PEPPER_USE_NEXT`, then
   `CREDENTIAL_PEPPER_NEXT`. Deploy. Keep the old key in your password manager for another
   30 days.

A deploy that happens in between, from a merge for example, does no harm at any point.

### How far is it?

In Neon's SQL editor, at any time. It only reads, and shows no IDs:

```sql
select coalesce(substring(d.credential_hash from '^([0-9a-f]{8}):'), 'first key') as key,
       count(*)::int as devices,
       (count(*) filter (where coalesce(d.last_seen_at, d.created_at) <= now() - interval '30 days'))::int as not_seen_for_30_days
  from devices d
  join households h on h.id = d.household_id and h.deleted_at is null
  left join members m on m.id = d.member_id
 where d.revoked_at is null
   and (d.member_id is null or (m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())))
 group by 1 order by 2 desc;
```

`first key` is the one from before there were marks. The others are marks, as
`check-credential-key` says them. **This leaves out open invitations**, which the log has.

While there are two keys, the log of the function `expire-sitters` has the same once a
day, at 09:00 UTC, with the invitations that are still open (they last a week at most). It
calls each key by its mark, or "the first key", and by its setting. At its end:

| Log | Meaning |
|---|---|
| `Nothing needs the other key any more (…)` | The old key, which it names, can go: step 3 |
| `Keep both keys` | Some are still on the other one, or [something is odd](#if-something-is-wrong) about the settings or [the number](#a-wrong-number) |
| `is accepted but not in use` | It is still step 1, or step 2 didn't take: `CREDENTIAL_PEPPER_USE_NEXT` must be exactly `1`. Or you went [back](#going-back) |
| `A key is missing for …` | That many were linked with a key that is in neither setting |

**A device that was off for months** still gets in, and moves, for as long as the old
key is there. After step 3 it has to be linked again like a new one: a phone says that it was
signed out, an iPad that it no longer has access. One that was seen in the last 30 days is
told only that the service is unavailable, and keeps trying, in case the old key went too
early. To let such a device in, set `CREDENTIAL_PEPPER_NEXT` to the old key and deploy.

### Going back

| From | Do this | Then |
|---|---|---|
| Step 1 | Delete `CREDENTIAL_PEPPER_NEXT`, deploy | All is as it was |
| Step 2 | Delete `CREDENTIAL_PEPPER_USE_NEXT`, deploy | Both keys are accepted, and devices move back when they call. Delete `CREDENTIAL_PEPPER_NEXT` only once the log counts 0 devices and 0 invitations and requests on it, and 0 on neither. Go by these counts: its last words stay "Keep both keys" |
| Step 3 | Set `CREDENTIAL_PEPPER_NEXT` to the **old** key, deploy | Both are accepted again, the new one stays in use. To take the old one out again, go by the counts here too |

If monitors aren't working, go back at once, without waiting for the 65 minutes.

**Never publish an older deploy in Netlify instead.** Count on it that it comes with the
settings of its day (Netlify's documentation doesn't say so plainly). One from before
step 1 doesn't know the new key, and one from before this page existed would refuse every
device that has moved: iPads then stop until somebody reloads them.

### After a leak

The key alone opens nothing: a device's own secret is 256 random bits, which nobody can
work out from it. So nobody needs to be locked out, and the steps are the same, only
without waiting longer than the 65 minutes: 1, 2, reload every device, 3.

If somebody may have a copy of the **database** too, they could work out the short codes of
open invitations. Cancel those at once under People & invites. A leaked `DATABASE_URL` is
worse than this key: [replace it](#the-database) first.

### If something is wrong

A linked device isn't refused because of a wrong, missing, damaged or swapped key. It hears
"Service unavailable" and keeps trying, iPads at least every 30 seconds, and is back by
itself once it is right. The exceptions:

- **Who is just joining** is told that the invitation, code or request isn't valid. An
  invitation that nobody had used yet works again once the key is right. A phone that had
  already sent its request drops it, and its invitation then counts as used: make a new one.
- **Who joined or set up a family while the key was wrong** has to do it again afterwards.
- **A device not seen for 30 days** is refused if one of the two keys is right for others. An
  iPad then stops asking: reload RiseLight on it once the key is right.
- **A family that began less than a day ago** may be refused. Reload, too.

Views that are open go on meanwhile. Put it right the same
day: each iPad that tries counts as 2,880 calls a day in Netlify and keeps the database awake.

The function log says, without the key:

| Log | Do this |
|---|---|
| `linked with a key that is not in CREDENTIAL_PEPPER` | The key is another one, or the old one went too early. Set the missing one as `CREDENTIAL_PEPPER_NEXT`, deploy |
| `Missing CREDENTIAL_PEPPER` | There is no key. Set it, deploy |
| `CREDENTIAL_PEPPER is missing, so only…` | Set it, deploy |
| `CREDENTIAL_PEPPER… is damaged` | Copy it again from the password manager, deploy |
| `was not made with "npm run new-credential-key"` | Fine if it is the old key, put there to let devices in. A new one must be made with that: nobody moves to this one |
| `CREDENTIAL_PEPPER_USE_NEXT is not 1`, `is 1, but…` | Devices don't move. Set it to `1`, or put the new key in `CREDENTIAL_PEPPER_NEXT`, deploy |

### A wrong number

The number of the first key is kept in the database, so that a wrong key is noticed. It is
written once, by the first device that was linked at least a day before. It could only be wrong if
a wrong key was in use for more than a day before that. Then a mistake with the key
would refuse devices, and they wouldn't move back to the first key. To repair it, with the
right key live and every device getting in:

```sql
delete from api_rate_limits where key = 'credential-key:first';
```

Open RiseLight on a phone that has long been linked, and [check](#check-your-copy-today) again.

### What else hangs on it

| | In a replacement |
|---|---|
| Invitations, codes and requests to join | Go on working while both keys are there |
| Signing in with Google or Apple | One begun just before steps 2 or 3 says that it ran out. Sign in again |
| Passes that save asking the database | End. Each open phone asks it once more, and for about 2 minutes as it did before there were passes |
| The families' marks in Netlify Blobs | Begin anew under other names. The old ones stay unused, a few bytes each |
| Alerts of sound and movement: each phone's choices, and where Apple reaches it | Stay. They hang on the device, not on its key |
| Six-digit codes for approving | Kept as they were made |
| Connection tickets, LiveKit tokens | Don't use it |

## The key is lost

**First: don't deploy, and stop automatic deploys in Netlify.** The deploy that is live
still has the key, and everything goes on working. Look for a copy. If Netlify still
shows it, copy it from there, and nothing is lost. If you only lost your copy and
Netlify doesn't show it, it works for as long as the setting is left alone, but it can't
be replaced without the steps below.

If it is really gone, every device has to be linked again:

1. Make a new key, save it, and set it as `CREDENTIAL_PEPPER`. Delete the other two
   settings. Deploy. All devices now say that the service is unavailable, and wait.
2. Ask `check-credential-key` for the new key's mark. In Neon's SQL editor, with that
   mark in place of MARK, sign out every device that is not on it. This can't be undone
   in the app:

   ```sql
   update devices set revoked_at = now() where revoked_at is null and credential_hash not like 'MARK:%';
   ```

   Their alerts of sound and movement go with them: choose them again on each phone.

3. Link the phones. A parent who connected a Google or Apple account signs in with it on
   the "Link this phone" page and is in the same family as before, with its rooms.
   Then on each iPad: Settings > Baby monitor > **Use this one instead**, and scan
   its code with that phone, choosing the same room.
4. Without a connected account nobody can show that the old family is theirs: set up the
   iPad as new, and the phones with its code.

## LiveKit

The pair makes the tokens that devices join with, and lets our server close rooms.
**Whoever has it can watch and listen.** After a leak do all of this at once.

1. In LiveKit Cloud, make a second API key in the same project. Leave the first.
2. In Netlify, set `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` to the new pair, both,
   then deploy. `LIVEKIT_URL` stays.
3. Reload RiseLight on every iPad and phone, and check picture and sound.
4. Delete the first key in LiveKit Cloud. LiveKit's documentation doesn't say what that does
   to somebody who joined with it, so do it by day and look at each room afterwards.
   A device that is dropped asks our server for a new token by itself.

If the two don't belong together, no new view starts through LiveKit, and devices keep
trying until they do. Nothing has to be linked again.

## The connection service

See [Changing the keys](../services/connection/HOSTING.md#changing-the-keys). The
service accepts several public halves, so old and new work side by side. An iPad that is
out of LiveKit goes back to it once. If the key is wrong, iPads stay in LiveKit and phones use it.

## The database

Neon has one password for the role in `DATABASE_URL`. From resetting it until the next
deploy is live, no device gets in: they hear "Service unavailable" and keep trying, and open
views go on. So by day: reset it, set `DATABASE_URL` in Netlify at once, deploy, and
open each room.

## Apple's push key

Only for notices of sound and movement; the monitor doesn't need it. Make a second key in
Apple's developer account (others report that Apple allows two at a time), remove the two settings
in Netlify and send the new one as in [CAPACITOR.md](../CAPACITOR.md), deploy, and only then revoke the old one. Phones keep
their addresses, as those belong to the app and not to the key. In between, notices may be missing.

## Trying it on a test copy

Every key of a test copy starts with `test-`. `npm run new-credential-key -- --test` makes
such a one, and the server takes it like any other that it made. How each step above is
tried there is in [test-site.md](test-site.md#using-it). Never use one on the live site.
