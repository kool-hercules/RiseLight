-- Multiple nurseries (F4): a nursery device that started its own family joins
-- an existing one. Additive: one nullable-column pair, one check and one new
-- function. No existing function, row or client-visible behavior changes, so it
-- is safe to apply while the previous app version is live.
--
-- The flow: the new nursery device shows a nursery_claim code; an owner's or
-- admin's phone redeems it (which records who is asking); someone standing at
-- the nursery device approves. decide_join_request keeps refusing
-- nursery_claim: a claim adds a room, not a person.

alter table pairing_requests
  -- The owner's or admin's phone that scanned the nursery's code.
  add column claimed_by_device_id uuid references devices(id) on delete cascade,
  -- Set when the new device takes over an existing nursery (lost or replaced
  -- hardware); null adds a new one.
  add column replaces_monitor_id uuid references monitors(id) on delete cascade,
  -- One direction only, so it holds for every row that exists when this runs
  -- (both columns are new and null). A claim with no claimant is refused by
  -- claim_nursery instead.
  add constraint pairing_requests_claim_shape check (
    purpose = 'nursery_claim' or (claimed_by_device_id is null and replaces_monitor_id is null)
  );

-- Approve or reject a claim, from the nursery device being claimed. Holds both
-- families' row locks. previousRooms are for the caller to close after commit.
create function claim_nursery(
  claim_request_id uuid,
  nursery_device_id uuid,
  decision text
) returns jsonb
language plpgsql as $$
declare
  nursery family_actor;
  claimant family_actor;
  pending pairing_requests%rowtype;
  claiming_household uuid;
  joined_monitor_id uuid;
  replaced_device_id uuid;
  nursery_name text;
  rooms text[] := '{}';
begin
  if decision not in ('approve', 'reject') then raise exception 'invalid pairing decision'; end if;

  -- Lock both families in id order, so two claims can't deadlock.
  select d.household_id into claiming_household
    from pairing_requests r join devices d on d.id = r.claimed_by_device_id
   where r.id = claim_request_id;
  perform 1 from households
    where id = claiming_household or id = (select household_id from devices where id = nursery_device_id)
    order by id for update;

  nursery := lock_family_actor(nursery_device_id);
  if nursery.kind <> 'nursery' then raise exception 'not authorized'; end if;

  select * into pending
    from pairing_requests
   where id = claim_request_id and household_id = nursery.household_id
     and purpose = 'nursery_claim' and status = 'pending' and expires_at > now()
   for update;
  if not found then raise exception 'pairing request is not pending'; end if;

  if decision = 'reject' then
    update pairing_requests set status = 'rejected', decided_by_device_id = nursery.device_id, decided_at = now()
     where id = pending.id;
    return jsonb_build_object('status', 'rejected');
  end if;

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

  select monitor_id into joined_monitor_id from devices where id = nursery.device_id;

  if pending.replaces_monitor_id is null then
    nursery_name := pending.display_name;
    if exists (
      select 1 from monitors where household_id = claimant.household_id and removed_at is null
         and lower(display_name) = lower(nursery_name)
    ) then
      raise exception 'nursery name taken';
    end if;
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
    select display_name into nursery_name from monitors
     where id = pending.replaces_monitor_id and household_id = claimant.household_id and removed_at is null;
    if not found then raise exception 'nursery to replace not found'; end if;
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
         decided_by_device_id = nursery.device_id, decided_at = now()
   where id = pending.id;

  -- The device's own, now empty, family is finished with.
  update pairing_requests set status = 'rejected', decided_by_device_id = nursery.device_id, decided_at = now()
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
