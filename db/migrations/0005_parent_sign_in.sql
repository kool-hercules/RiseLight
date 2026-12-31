-- Parent sign-in: what the server needs so that a person can connect a Google
-- or Apple account and link further devices with it, without a code. Nothing
-- uses it yet. Additive: one table, one index, two triggers and new functions.
-- Two functions are replaced: retire_family_member does what it did, and
-- revoke_monitor_device now disconnects the person's account, if they have one.
-- Handlers deployed before this migration keep working. The way back is
-- db/rollback/0005_parent_sign_in.sql.
--
-- Signing in never creates a session. It proves an account once, and the
-- outcome is an ordinary device credential, like the one a code brings.
--
--   * A person's account is members.account_id (0002). Only connect_account
--     sets it, from a device that is already linked.
--   * account_identities.email and its two companions stay empty. Nothing
--     here or in the handlers may write them.
--   * One account has one provider. A second could only be added safely by
--     proving the first again: an account can reach several families, and one
--     phone in one of them must not open the others.
--   * Nothing a device does alone reaches beyond its own family. What does
--     (complete_sign_in, delete_account) needs a fresh sign-in with the very
--     account it is about.
--   * Babysitters can't add devices, so they can't connect or sign in either.
--   * Lock order everywhere: families (by id), then the sign-in, then the account.

-- Give up rather than hold up every request behind us. Nothing is applied then.
set local lock_timeout = '3s';

-- Somebody who was removed keeps no account. From here on a trigger sees to it.
update members set account_id = null where removed_at is not null and account_id is not null;

-- One try at signing in, for ten minutes. Finishing it takes two secrets: the
-- one the device that started it keeps, and the one handed only to the browser
-- that came back from Google or Apple. So a sign-in link sent to somebody else
-- gives its sender nothing.
create table account_sign_ins (
  id uuid primary key default gen_random_uuid(),
  provider text not null check (provider in ('google', 'apple')),
  state_hash text not null unique,
  -- Becomes the new device's credential_hash, unless this connects an account.
  device_secret_hash text not null,
  -- The linked device that connects an account; null for one that wants in.
  connecting_device_id uuid references devices(id) on delete cascade,
  returns_to_app boolean not null default false,
  -- Both set once the provider has said who it is.
  subject text check (length(subject) between 1 and 255),
  completion_hash text unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  constraint account_sign_ins_proven_shape check ((subject is null) = (completion_hash is null))
);
create index account_sign_ins_expiry_idx on account_sign_ins(expires_at);

create unique index account_identities_one_per_account_idx on account_identities(account_id);

-- An account nobody in any family is connected to is not kept.
create function forget_unused_account(unused_account_id uuid) returns void
language plpgsql as $$
begin
  -- First the lock, then a fresh look: connect_account may just have used it.
  perform 1 from accounts where id = unused_account_id for update;
  delete from accounts a where a.id = unused_account_id
    and not exists (select 1 from members m where m.account_id = a.id);
end;
$$;

-- However a person is removed, also by an older handler, their account goes.
create function unlink_removed_member() returns trigger
language plpgsql as $$
begin
  new.account_id := null;
  return new;
end;
$$;
create trigger members_unlink_removed
  before update on members
  for each row when (new.removed_at is not null and new.account_id is not null)
  execute function unlink_removed_member();

create function forget_unlinked_account() returns trigger
language plpgsql as $$
begin
  perform forget_unused_account(old.account_id);
  return null;
end;
$$;
create trigger members_forget_account
  after update on members
  for each row when (old.account_id is not null and new.account_id is distinct from old.account_id)
  execute function forget_unlinked_account();

-- Whether this person still has a way in: a linked device, or an account to
-- link one with. Someone with neither would stay in the family unseen, and an
-- owner like that would keep it from ever getting another.
create function member_can_return(checked_member_id uuid) returns boolean
language sql stable as $$
  select exists (select 1 from devices where member_id = checked_member_id and revoked_at is null)
      or exists (select 1 from members where id = checked_member_id and account_id is not null and access_role <> 'sitter')
$$;

-- retire_family_member without giving the rooms new names, which would drop
-- everyone who is watching. Enough on its own only for somebody whose devices
-- have no access left already, or gave it up themselves.
create function end_member(
  ended_member_id uuid,
  actor_member_id uuid,
  actor_device_id uuid,
  event_kind text
) returns void
language plpgsql as $$
begin
  update members set removed_at = now(), removed_by_member_id = actor_member_id
   where id = ended_member_id and removed_at is null;
  update devices set revoked_at = now(), revoked_by_member_id = actor_member_id
   where member_id = ended_member_id and revoked_at is null;

  update pairing_requests r set status = 'rejected', decided_at = now(), decided_by_device_id = actor_device_id
    from pairing_invites i
   where i.id = r.invite_id and r.status = 'pending'
     and (i.created_by_member_id = ended_member_id or i.target_member_id = ended_member_id);
  update pairing_invites set revoked_at = now()
   where (created_by_member_id = ended_member_id or target_member_id = ended_member_id)
     and consumed_at is null and revoked_at is null and expires_at > now();

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  select household_id, actor_member_id, actor_device_id, event_kind, id, '{}' from members where id = ended_member_id;
end;
$$;

-- As in 0002, with its first part in end_member.
create or replace function retire_family_member(
  retired_member_id uuid,
  actor_member_id uuid,
  actor_device_id uuid,
  event_kind text
) returns text[]
language plpgsql as $$
begin
  perform end_member(retired_member_id, actor_member_id, actor_device_id, event_kind);
  return rotate_nursery_rooms(array(select member_nursery_ids(retired_member_id)));
end;
$$;

-- Signing in on a device that is in no family ---------------------------------------

-- The device this secret already opens, if its access still holds.
create function signed_in_device(secret_hash text) returns jsonb
language sql stable as $$
  select jsonb_build_object(
    'status', 'signed_in', 'deviceId', d.id, 'householdId', d.household_id, 'monitorId', d.monitor_id,
    'displayName', d.display_name, 'role', d.role, 'memberName', m.display_name
  )
    from devices d
    join members m on m.id = d.member_id
    join households h on h.id = d.household_id
   where d.credential_hash = secret_hash and d.kind = 'member' and d.revoked_at is null
     and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())
     and h.deleted_at is null
$$;

-- Finishes a sign-in. The account has to be connected to somebody in a family
-- already: 'signed_in' with the new device, 'choose_family' where there are
-- several (call again with one), or 'no_family', and then nothing is kept.
-- Asking again with the same secret, after a lost answer, gives the same device.
create function complete_sign_in(
  secret_hash text,
  completion_secret_hash text,
  device_name text,
  chosen_household_id uuid default null
) returns jsonb
language plpgsql as $$
declare
  attempt account_sign_ins%rowtype;
  families jsonb;
  household uuid;
  person members%rowtype;
  home uuid;
  device uuid;
  known jsonb;
begin
  known := signed_in_device(secret_hash);
  if known is not null then return known; end if;

  select * into attempt from account_sign_ins
   where device_secret_hash = secret_hash and completion_hash = completion_secret_hash
     and connecting_device_id is null and expires_at > now();
  if not found then raise exception 'sign-in not found'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'householdId', h.id, 'familyName', h.display_name, 'memberName', m.display_name,
           -- Most families never chose a name, so their rooms tell them apart.
           'nurseryNames', (select jsonb_agg(n.display_name order by n.sort_order, n.created_at)
                              from monitors n where n.id in (select member_nursery_ids(m.id)))
         ) order by m.created_at, m.id), '[]')
    into families
    from account_identities i
    join members m on m.account_id = i.account_id and m.removed_at is null and m.access_role <> 'sitter'
    join households h on h.id = m.household_id and h.deleted_at is null
   where i.provider = attempt.provider and i.subject = attempt.subject
     and exists (select 1 from member_nursery_ids(m.id))
     and (chosen_household_id is null or h.id = chosen_household_id);

  if jsonb_array_length(families) = 0 then
    delete from account_sign_ins where id = attempt.id;
    return jsonb_build_object('status', 'no_family');
  end if;
  if jsonb_array_length(families) > 1 then
    return jsonb_build_object('status', 'choose_family', 'families', families);
  end if;

  household := (families -> 0 ->> 'householdId')::uuid;
  perform 1 from households where id = household for update;
  -- The same request, sent twice, may have been answered while this one waited.
  known := signed_in_device(secret_hash);
  if known is not null then return known; end if;
  perform 1 from account_sign_ins where id = attempt.id and expires_at > now() for update;
  if not found then raise exception 'sign-in not found'; end if;

  -- Under the lock, so that nobody removed or disconnected meanwhile gets in.
  select m.* into person
    from account_identities i
    join members m on m.account_id = i.account_id and m.removed_at is null and m.access_role <> 'sitter'
    join households h on h.id = m.household_id and h.deleted_at is null
   where i.provider = attempt.provider and i.subject = attempt.subject and m.household_id = household;
  select n.id into home from monitors n
   where n.id in (select member_nursery_ids(person.id)) order by n.sort_order, n.created_at limit 1;
  delete from account_sign_ins where id = attempt.id;
  if home is null then return jsonb_build_object('status', 'no_family'); end if;

  insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
  values (household, home, person.id, device_name, 'member', secret_hash)
  returning id into device;
  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
  values (household, person.id, device, 'device_signed_in', person.id, device, jsonb_build_object('provider', attempt.provider));
  return signed_in_device(secret_hash);
end;
$$;

-- Connecting an account, from a linked device -----------------------------------------

-- Connects the proven account to the person this device belongs to.
--
-- If the account is connected to another person of this family, they are one
-- person listed twice. This then returns 'confirm_merge' with both, and only
-- when called again with that person's id moves this device to them. They stay
-- as they are, so what a device gains is exactly what signing in with the
-- account would give it anyway. It moves only this device, which is the only
-- one that proved the account; the entry it leaves ends with its last device.
--
-- Never the other way round: where this device's person may do or see more than
-- the connected one, it is refused. Otherwise anybody who gets hold of an
-- owner's phone for a minute could make their own entry the owner.
create function connect_account(
  acting_device_id uuid,
  secret_hash text,
  completion_secret_hash text,
  confirmed_member_id uuid default null
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  attempt account_sign_ins%rowtype;
  mine members%rowtype;
  other members%rowtype;
  proven_account uuid;
begin
  actor := lock_family_actor(acting_device_id);
  if actor.kind <> 'member' or actor.access_role = 'sitter' then raise exception 'not authorized'; end if;

  select * into attempt from account_sign_ins
   where device_secret_hash = secret_hash and completion_hash = completion_secret_hash
     and connecting_device_id = actor.device_id and expires_at > now()
   for update;
  if not found then raise exception 'sign-in not found'; end if;
  select * into mine from members where id = actor.member_id;

  select account_id into proven_account from account_identities
   where provider = attempt.provider and subject = attempt.subject;

  if mine.account_id is not null then
    -- Never a second way into the same account: see the top.
    if mine.account_id is distinct from proven_account then raise exception 'another account is connected'; end if;
    -- Connected already: nothing new to tell anyone.
    delete from account_sign_ins where id = attempt.id;
    return jsonb_build_object('status', 'connected');
  end if;

  if proven_account is null then
    insert into accounts default values returning id into proven_account;
    insert into account_identities (account_id, provider, subject) values (proven_account, attempt.provider, attempt.subject)
      on conflict (provider, subject) do nothing;
    if not found then
      -- Another family connected it while this waited: join that one.
      delete from accounts where id = proven_account;
      select account_id into proven_account from account_identities
       where provider = attempt.provider and subject = attempt.subject;
    end if;
  end if;
  perform 1 from accounts where id = proven_account for update;
  if not found then raise exception 'sign-in not found'; end if;

  select * into other from members
   where household_id = actor.household_id and account_id = proven_account and removed_at is null;
  if found then
    if other.access_role = 'sitter'
      or (mine.access_role <> other.access_role and not family_role_manages(other.access_role, mine.access_role))
      or exists (select member_nursery_ids(mine.id) except select member_nursery_ids(other.id))
    then
      raise exception 'connected entry has less access';
    end if;
    if confirmed_member_id is distinct from other.id then
      return jsonb_build_object(
        'status', 'confirm_merge',
        'from', jsonb_build_object('memberId', mine.id, 'name', mine.display_name, 'accessRole', mine.access_role),
        'into', jsonb_build_object('memberId', other.id, 'name', other.display_name, 'accessRole', other.access_role)
      );
    end if;

    update devices set member_id = other.id where id = actor.device_id;
    -- What this device did stays its person's.
    update pairing_requests set created_member_id = other.id
     where approved_device_id = actor.device_id and created_member_id = mine.id;
    update pairing_invites set created_by_member_id = other.id
     where created_by_device_id = actor.device_id and created_by_member_id = mine.id;
    insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
    values (actor.household_id, other.id, actor.device_id, 'entries_merged', other.id, actor.device_id,
            jsonb_build_object('provider', attempt.provider, 'fromMemberId', mine.id, 'fromName', mine.display_name));
    if not member_can_return(mine.id) then
      perform end_member(mine.id, other.id, actor.device_id, 'member_merged');
    end if;
    delete from account_sign_ins where id = attempt.id;
    return jsonb_build_object('status', 'merged', 'memberId', other.id, 'name', other.display_name,
                              'accessRole', other.access_role, 'role', legacy_member_role(other.access_role));
  end if;
  update members set account_id = proven_account where id = mine.id;
  delete from account_sign_ins where id = attempt.id;
  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
  values (actor.household_id, mine.id, actor.device_id, 'account_connected', mine.id, actor.device_id,
          jsonb_build_object('provider', attempt.provider));
  return jsonb_build_object('status', 'connected');
end;
$$;

-- Ending it -----------------------------------------------------------------------------

-- Disconnects a person's account in this family, so that it links no further
-- device. Those that are linked stay. For whoever may revoke that person's
-- devices: themself, someone who manages them, or the nursery device.
create function disconnect_account(
  acting_device_id uuid,
  disconnected_member_id uuid
) returns void
language plpgsql as $$
declare
  actor family_actor;
  target members%rowtype;
begin
  actor := lock_family_actor(acting_device_id);
  select * into target from members
   where id = disconnected_member_id and household_id = actor.household_id and removed_at is null;
  if not found then raise exception 'member not found'; end if;
  if not (actor.kind = 'nursery' or target.id = actor.member_id or family_role_manages(actor.access_role, target.access_role)) then
    raise exception 'not authorized';
  end if;
  if target.account_id is null then raise exception 'no account connected'; end if;

  update members set account_id = null where id = target.id;
  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'account_disconnected', target.id, '{}');
  if not member_can_return(target.id) then
    perform end_member(target.id, actor.member_id, actor.device_id, 'member_removed');
  end if;
end;
$$;

-- Taking a phone away, and what is left to somebody who had the phone for a
-- minute and connected an account of their own.
--
--   revoke_monitor_device       That phone is out, and the account is
--       disconnected: no way back without a new invitation. If it was the
--       person's last phone, they leave the family.
--   revoke_lost_device          The same, for anybody's own phone too.
--   revoke_device_keep_member   That phone is out, and the account stays
--       connected and can link another. Only for whoever chooses that.
--
-- Phones the account has linked already are the person's phones like any other:
-- they stay in the list until they are revoked themselves.

-- As in 0002, except that it also disconnects the account of somebody who has
-- other phones. Without an account nothing changes.
create or replace function revoke_monitor_device(
  actor_device_id uuid,
  target_device_id uuid,
  next_room_name text
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  target devices%rowtype;
  owner_of_target members%rowtype;
  home_room text;
  rooms text[];
begin
  actor := lock_family_actor(actor_device_id);
  if not (actor.kind = 'nursery' or actor.access_role in ('owner', 'admin')) then raise exception 'not authorized'; end if;
  if actor_device_id = target_device_id then raise exception 'cannot revoke current device'; end if;

  select * into target from devices
   where id = target_device_id and household_id = actor.household_id and kind = 'member' and revoked_at is null
   for update;
  if not found then raise exception 'device not found'; end if;
  select * into owner_of_target from members where id = target.member_id;

  if not (
    actor.kind = 'nursery'
    or target.member_id = actor.member_id
    or family_role_manages(actor.access_role, owner_of_target.access_role)
  ) then
    raise exception 'not authorized';
  end if;

  select room_name into home_room from monitors where id = target.monitor_id;

  if exists (
    select 1 from devices where member_id = target.member_id and revoked_at is null and id <> target.id
  ) then
    update devices set revoked_at = now(), revoked_by_member_id = actor.member_id where id = target.id;
    rooms := rotate_nursery_rooms(array(select member_nursery_ids(target.member_id)));
    insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
    values (actor.household_id, actor.member_id, actor.device_id, 'device_revoked', target.member_id, target.id, '{}');
    if owner_of_target.account_id is not null then perform disconnect_account(actor_device_id, target.member_id); end if;
  else
    rooms := retire_family_member(target.member_id, actor.member_id, actor.device_id, 'member_removed');
  end if;

  return jsonb_build_object('previousRoom', home_room, 'previousRooms', to_jsonb(rooms));
end;
$$;

create function revoke_lost_device(
  acting_device_id uuid,
  lost_device_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  person members%rowtype;
begin
  actor := lock_family_actor(acting_device_id);
  if actor.device_id = lost_device_id then raise exception 'cannot revoke current device'; end if;
  select m.* into person from devices d join members m on m.id = d.member_id
   where d.id = lost_device_id and d.household_id = actor.household_id and d.kind = 'member' and d.revoked_at is null;
  if not found then raise exception 'device not found'; end if;
  -- Both functions below check who may.
  if person.account_id is not null then perform disconnect_account(acting_device_id, person.id); end if;
  -- One's own is for everybody; revoke_monitor_device is for owners and admins.
  if person.id = actor.member_id then return revoke_device(acting_device_id, lost_device_id); end if;
  return revoke_monitor_device(acting_device_id, lost_device_id, null);
end;
$$;

create function revoke_device_keep_member(
  acting_device_id uuid,
  target_device_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  person uuid;
  result jsonb;
begin
  actor := lock_family_actor(acting_device_id);
  if actor.device_id = target_device_id then raise exception 'cannot revoke current device'; end if;
  select member_id into person from devices where id = target_device_id;
  -- Checks who may, and that it is a phone of this family.
  result := revoke_device(acting_device_id, target_device_id);
  -- Undoes that. Nobody stays in a family with no way to come back.
  if not member_can_return(person) then raise exception 'no account connected'; end if;
  return result;
end;
$$;

-- Signs out the device that asks, and no other. The rooms keep their names, so
-- nobody else is dropped; the caller puts this device out of them.
create function sign_out_device(acting_device_id uuid) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  stays boolean;
begin
  actor := lock_family_actor(acting_device_id);
  if actor.kind <> 'member' then raise exception 'not authorized'; end if;

  update devices set revoked_at = now(), revoked_by_member_id = actor.member_id where id = actor.device_id;
  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'device_signed_out', actor.member_id, actor.device_id, '{}');
  stays := member_can_return(actor.member_id);
  if not stays then perform end_member(actor.member_id, actor.member_id, actor.device_id, 'member_left'); end if;
  return jsonb_build_object('memberStays', stays);
end;
$$;

-- Deletes the account of the person who asks, in every family. Their linked
-- devices keep working, as if they had only ever used codes. It reaches other
-- families, so having the phone is not enough: it takes a fresh sign-in with
-- this account, begun on this device as if to connect it.
create function delete_account(
  acting_device_id uuid,
  secret_hash text,
  completion_secret_hash text
) returns void
language plpgsql as $$
declare
  actor family_actor;
  attempt account_sign_ins%rowtype;
  deleted_account uuid;
  person record;
  locked uuid[];
begin
  select m.account_id into deleted_account from devices d join members m on m.id = d.member_id where d.id = acting_device_id;
  select array_agg(id) into locked from (
    select h.id from households h
     where h.id = (select household_id from devices where id = acting_device_id)
        or h.id in (select household_id from members where account_id = deleted_account)
     order by h.id for update
  ) families;
  actor := lock_family_actor(acting_device_id);
  if actor.kind <> 'member' then raise exception 'not authorized'; end if;

  select * into attempt from account_sign_ins
   where device_secret_hash = secret_hash and completion_hash = completion_secret_hash
     and connecting_device_id = actor.device_id and expires_at > now()
   for update;
  if not found then raise exception 'sign-in not found'; end if;
  perform 1 from accounts a join members m on m.account_id = a.id
   where a.id = deleted_account and m.id = actor.member_id for update of a;
  if not found then raise exception 'no account connected'; end if;
  if not exists (
    select 1 from account_identities where account_id = deleted_account and provider = attempt.provider and subject = attempt.subject
  ) then
    raise exception 'another account is connected';
  end if;
  if exists (select 1 from members where account_id = deleted_account and household_id <> all(locked)) then
    raise exception 'account has just changed';
  end if;
  delete from account_sign_ins where provider = attempt.provider and subject = attempt.subject;

  for person in select id, household_id from members where account_id = deleted_account order by id loop
    update members set account_id = null where id = person.id;
    insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
    values (person.household_id, person.id, case when person.id = actor.member_id then actor.device_id end,
            'account_deleted', person.id, '{}');
    if not member_can_return(person.id) then
      perform end_member(person.id, person.id, null, 'member_left');
    end if;
  end loop;
end;
$$;
