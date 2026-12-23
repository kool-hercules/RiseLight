-- Multiple nurseries (F4): a nursery device that started its own family joins
-- an existing one, and nurseries are renamed and removed. Additive: three
-- nullable columns, one check and three new functions. No existing function, row or client-visible
-- behavior changes, so it is safe to apply while the previous app version is
-- live.
--
-- Joining takes three steps, because a nursery device can pair phones and
-- remove anyone, the owner included, so letting one in is the family's call:
--   1. The new device shows a nursery_claim code, and an owner's or admin's
--      phone redeems it (nursery-claims.ts), which records who is asking.
--   2. Someone at the device approves, which only records that.
--   3. The same phone confirms, and only then does anything move.
-- decide_join_request keeps refusing nursery_claim: a claim adds a room, not a
-- person.

-- Give up rather than queue behind a long transaction and hold up every
-- request behind us. Nothing is applied then; run it again.
set local lock_timeout = '3s';

alter table pairing_requests
  -- The owner's or admin's phone that scanned the nursery's code.
  add column claimed_by_device_id uuid references devices(id) on delete cascade,
  -- Set when the new device takes over an existing nursery (lost or replaced
  -- hardware); null adds a new one.
  add column replaces_monitor_id uuid references monitors(id) on delete cascade,
  -- The new device, once it approved. The claimant's confirmation lets in this
  -- device and no other that has since taken its place.
  add column nursery_approved_by_device_id uuid references devices(id) on delete cascade,
  -- One direction only, so it holds for every row that exists when this runs
  -- (the columns are new and null). A claim with no claimant is refused by
  -- claim_nursery instead.
  add constraint pairing_requests_claim_shape check (
    purpose = 'nursery_claim' or (
      claimed_by_device_id is null and replaces_monitor_id is null and nursery_approved_by_device_id is null
    )
  );

-- Decides a claim, for whichever side is calling. From the nursery device being
-- claimed, 'approve' records its approval and returns 'confirm'. From the phone
-- that scanned the code, 'approve' then moves the nursery and returns
-- 'approved'. Either side can reject until then. Holds both families' row
-- locks. previousRooms are for the caller to close after commit.
create function claim_nursery(
  claim_request_id uuid,
  acting_device_id uuid,
  decision text
) returns jsonb
language plpgsql as $$
declare
  acting family_actor;
  nursery family_actor;
  claimant family_actor;
  pending pairing_requests%rowtype;
  joined_monitor_id uuid;
  replaced_device_id uuid;
  nursery_name text;
  rooms text[] := '{}';
begin
  if decision not in ('approve', 'reject') then raise exception 'invalid pairing decision'; end if;

  -- Lock both families in id order, so two claims can't deadlock.
  perform 1 from households
    where id in (
      select household_id from pairing_requests where id = claim_request_id
      union
      select d.household_id from pairing_requests r join devices d on d.id = r.claimed_by_device_id
       where r.id = claim_request_id
      union
      select household_id from devices where id = acting_device_id
    )
    order by id for update;

  acting := lock_family_actor(acting_device_id);

  select * into pending
    from pairing_requests
   where id = claim_request_id and purpose = 'nursery_claim' and status = 'pending' and expires_at > now()
   for update;
  if not found then raise exception 'pairing request is not pending'; end if;
  if acting.kind = 'nursery' then
    if acting.household_id <> pending.household_id then raise exception 'pairing request is not pending'; end if;
  elsif acting.device_id is distinct from pending.claimed_by_device_id then
    raise exception 'not authorized';
  end if;

  if decision = 'reject' then
    update pairing_requests set status = 'rejected', decided_by_device_id = acting.device_id, decided_at = now()
     where id = pending.id;
    return jsonb_build_object('status', 'rejected');
  end if;

  -- The device being claimed, still the one that showed the code.
  begin
    select (lock_family_actor(d.id)).* into nursery from devices d
     where d.monitor_id = pending.monitor_id and d.household_id = pending.household_id
       and d.kind = 'nursery' and d.revoked_at is null;
  exception when raise_exception then
    raise exception 'pairing request is not pending';
  end;
  if nursery.device_id is null then raise exception 'pairing request is not pending'; end if;

  -- Whoever scanned the code must still be allowed to add a nursery now.
  begin
    claimant := lock_family_actor(pending.claimed_by_device_id);
  exception when raise_exception then
    raise exception 'claimant no longer has access';
  end;
  if claimant.kind <> 'member' or claimant.access_role not in ('owner', 'admin') then
    raise exception 'claimant no longer has access';
  end if;
  if claimant.household_id = nursery.household_id then raise exception 'already in this family'; end if;

  -- Only a family that is nothing but this device is absorbed. Phones are
  -- never carried over or cut off without anyone being told.
  if exists (
    select 1 from monitors n
     where n.household_id = nursery.household_id and n.removed_at is null
       and n.id <> (select monitor_id from devices where id = nursery.device_id)
  ) then
    raise exception 'nursery family has other nurseries';
  end if;
  if exists (
    select 1 from devices d join members m on m.id = d.member_id
     where d.household_id = nursery.household_id and d.kind = 'member'
       and d.revoked_at is null and m.removed_at is null
  ) then
    raise exception 'nursery family has phones';
  end if;

  if pending.replaces_monitor_id is null then
    nursery_name := pending.display_name;
    if exists (
      select 1 from monitors where household_id = claimant.household_id and removed_at is null
         and lower(display_name) = lower(nursery_name)
    ) then
      raise exception 'nursery name taken';
    end if;
  else
    select display_name into nursery_name from monitors
     where id = pending.replaces_monitor_id and household_id = claimant.household_id and removed_at is null;
    if not found then raise exception 'nursery to replace not found'; end if;
  end if;

  -- Step 2: the device agrees, and nothing moves yet.
  if acting.kind = 'nursery' then
    if acting.device_id <> nursery.device_id then raise exception 'pairing request is not pending'; end if;
    update pairing_requests set nursery_approved_by_device_id = nursery.device_id where id = pending.id;
    return jsonb_build_object('status', 'confirm');
  end if;

  -- Step 3: the family lets in the device that approved.
  if pending.nursery_approved_by_device_id is distinct from nursery.device_id then raise exception 'nursery has not approved'; end if;

  joined_monitor_id := pending.monitor_id;
  if pending.replaces_monitor_id is null then
    -- A new room, always: a phone removed from the absorbed family, or anything
    -- else holding a media token for the old room, must not reach this one.
    rooms := rotate_nursery_rooms(array[joined_monitor_id]);
    update monitors set
      household_id = claimant.household_id,
      display_name = nursery_name,
      sort_order = (select coalesce(max(sort_order), 0) + 1 from monitors
                     where household_id = claimant.household_id and removed_at is null)
     where id = joined_monitor_id;
    update devices set household_id = claimant.household_id where id = nursery.device_id;
  else
    -- The old device's media token must only open an empty room, and this
    -- device must leave the room it is in now.
    rooms := rotate_nursery_rooms(array[pending.replaces_monitor_id, joined_monitor_id]);
    update devices set revoked_at = now(), revoked_by_member_id = claimant.member_id
     where monitor_id = pending.replaces_monitor_id and kind = 'nursery' and revoked_at is null
    returning id into replaced_device_id;
    update monitors set removed_at = now() where id = joined_monitor_id;
    joined_monitor_id := pending.replaces_monitor_id;
    update devices set household_id = claimant.household_id, monitor_id = joined_monitor_id
     where id = nursery.device_id;
  end if;

  update pairing_requests set status = 'approved', approved_device_id = nursery.device_id,
         decided_by_device_id = acting.device_id, decided_at = now()
   where id = pending.id;

  -- The device's own, now empty, family is finished with.
  update pairing_requests set status = 'rejected', decided_by_device_id = acting.device_id, decided_at = now()
   where household_id = nursery.household_id and status = 'pending';
  update pairing_invites set revoked_at = now()
   where household_id = nursery.household_id and consumed_at is null and revoked_at is null;
  update members set removed_at = now() where household_id = nursery.household_id and removed_at is null;
  update households set deleted_at = now() where id = nursery.household_id;

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_device_id, detail)
  values (claimant.household_id, claimant.member_id, claimant.device_id,
          case when pending.replaces_monitor_id is null then 'nursery_added' else 'nursery_replaced' end,
          nursery.device_id,
          jsonb_build_object('nurseryId', joined_monitor_id, 'name', nursery_name, 'replacedDeviceId', replaced_device_id));

  return jsonb_build_object(
    'status', 'approved',
    'householdId', claimant.household_id,
    'monitorId', joined_monitor_id,
    'nurseryName', nursery_name,
    'previousRooms', to_jsonb(rooms)
  );
end;
$$;

-- Renames a nursery. Names are unique within a family, or every label and alert
-- that says which room is live would be ambiguous. The household lock (which
-- claim_nursery takes too) makes simultaneous changes queue, and the check runs
-- after it, so it sees whatever the one before wrote.
create function rename_nursery(
  actor_device_id uuid,
  renamed_monitor_id uuid,
  next_name text
) returns void
language plpgsql as $$
declare
  actor family_actor;
  previous_name text;
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' or actor.access_role not in ('owner', 'admin') then raise exception 'not authorized'; end if;

  select display_name into previous_name from monitors
   where id = renamed_monitor_id and household_id = actor.household_id and removed_at is null;
  if not found then raise exception 'nursery not found'; end if;
  if exists (
    select 1 from monitors
     where household_id = actor.household_id and removed_at is null and id <> renamed_monitor_id
       and lower(display_name) = lower(next_name)
  ) then
    raise exception 'nursery name taken';
  end if;

  update monitors set display_name = next_name where id = renamed_monitor_id;
  insert into family_events (household_id, actor_member_id, actor_device_id, kind, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'nursery_renamed',
          jsonb_build_object('nurseryId', renamed_monitor_id, 'from', previous_name, 'to', next_name));
end;
$$;

-- Removes a nursery: its device loses access and nobody can open the room again.
-- The family's last one stays (its device can be replaced instead). Under the
-- household lock, so of two people removing the last two rooms at the same
-- moment, the second is refused.
--
-- member_nurseries keeps its rows for the removed room on purpose. No rows
-- means every nursery, so without them someone limited to this room would see
-- all the others; with them they see none. Phones keep it as their home
-- nursery for the same reason: a build that can't name a room must be refused,
-- not moved to another one that it can't label.
--
-- A claim waiting to replace this nursery is refused by claim_nursery.
-- previousRooms are for the caller to close after commit.
create function remove_nursery(
  actor_device_id uuid,
  removed_monitor_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  nursery_name text;
  revoked_device_id uuid;
  ended_invites uuid[];
  rooms text[];
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' or actor.access_role not in ('owner', 'admin') then raise exception 'not authorized'; end if;

  select display_name into nursery_name from monitors
   where id = removed_monitor_id and household_id = actor.household_id and removed_at is null;
  if not found then raise exception 'nursery not found'; end if;
  if not exists (
    select 1 from monitors
     where household_id = actor.household_id and removed_at is null and id <> removed_monitor_id
  ) then
    raise exception 'last nursery';
  end if;

  -- Media tokens still out there must only open an empty room.
  rooms := rotate_nursery_rooms(array[removed_monitor_id]);
  update devices set revoked_at = now(), revoked_by_member_id = actor.member_id
   where monitor_id = removed_monitor_id and kind = 'nursery' and revoked_at is null
  returning id into revoked_device_id;
  update monitors set removed_at = now() where id = removed_monitor_id;

  -- Codes this nursery showed, and invitations to it and no room that is left.
  select coalesce(array_agg(i.id), '{}') into ended_invites
    from pairing_invites i
   where i.household_id = actor.household_id and i.revoked_at is null
     and (
       i.monitor_id = removed_monitor_id
       or (removed_monitor_id = any(i.grant_nursery_ids) and not exists (
         select 1 from monitors n
          where n.id = any(i.grant_nursery_ids) and n.household_id = i.household_id and n.removed_at is null
       ))
     )
     and (
       (i.consumed_at is null and i.expires_at > now())
       or exists (select 1 from pairing_requests r where r.invite_id = i.id and r.status = 'pending')
     );
  update pairing_requests set status = 'rejected', decided_by_device_id = actor.device_id, decided_at = now()
   where invite_id = any(ended_invites) and status = 'pending';
  update pairing_invites set revoked_at = now() where id = any(ended_invites);

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_device_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'nursery_removed', revoked_device_id,
          jsonb_build_object('nurseryId', removed_monitor_id, 'name', nursery_name));

  return jsonb_build_object('nurseryName', nursery_name, 'previousRooms', to_jsonb(rooms));
end;
$$;
