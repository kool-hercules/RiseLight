-- Review fixes to 0002's family functions. Replaces functions only: no
-- schema or data change, safe to apply while either app version is live.
--
-- * lock_family_actor: a nursery device whose nursery was removed can't act.
-- * decide_join_request: only the nursery's approval can make a new owner
--   (an admin approving in an ownerless family adds a caregiver), and a
--   request to add a phone to a sitter whose window ended is refused, and a
--   sitter can't add a phone for themself (permissions.ts invite.own_device).
-- * transfer_ownership / change_member_role: promoting to owner or admin
--   clears nursery scoping, because owners and admins see every nursery.

create or replace function lock_family_actor(acting_device_id uuid) returns family_actor
language plpgsql as $$
declare
  household uuid;
  actor family_actor;
begin
  select household_id into household from devices where id = acting_device_id;
  if not found then raise exception 'not authorized'; end if;
  perform 1 from households where id = household for update;

  select d.id, d.household_id, d.kind, d.member_id, m.access_role into actor
    from devices d
    join households h on h.id = d.household_id
    left join members m on m.id = d.member_id
   where d.id = acting_device_id
     and d.revoked_at is null
     and h.deleted_at is null
     and (
       (d.kind = 'nursery' and exists (select 1 from monitors n where n.id = d.monitor_id and n.removed_at is null))
       or (d.kind = 'member' and m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now()))
     );
  if not found then raise exception 'not authorized'; end if;
  return actor;
end;
$$;

create or replace function decide_join_request(
  pairing_request_id uuid,
  approver_device_id uuid,
  decision text
) returns jsonb
language plpgsql as $$
declare
  approver family_actor;
  pending pairing_requests%rowtype;
  invite pairing_invites%rowtype;
  inviter members%rowtype;
  target members%rowtype;
  joined_role member_role;
  joined_member_id uuid;
  joined_device_id uuid;
  device_nursery uuid;
begin
  if decision not in ('approve', 'reject') then raise exception 'invalid pairing decision'; end if;
  approver := lock_family_actor(approver_device_id);

  select * into pending
    from pairing_requests
   where id = pairing_request_id
     and household_id = approver.household_id
     and status = 'pending'
     and expires_at > now()
   for update;
  if not found then raise exception 'pairing request is not pending'; end if;

  select * into invite from pairing_invites where id = pending.invite_id;

  if pending.purpose = 'nursery_claim' then raise exception 'unsupported pairing purpose'; end if;

  if pending.purpose = 'device' then
    select * into target from members
     where id = invite.target_member_id and household_id = approver.household_id and removed_at is null
       and (access_expires_at is null or access_expires_at > now());
  end if;

  if not (
    approver.kind = 'nursery'
    or (pending.purpose = 'nursery_pairing' and approver.access_role in ('owner', 'admin'))
    or (pending.purpose = 'member' and family_can_grant(approver.access_role, invite.grant_role))
    or (pending.purpose = 'device' and target.id is not null and (
      (target.id = approver.member_id and approver.access_role <> 'sitter')
      or family_role_manages(approver.access_role, target.access_role)
    ))
  ) then
    raise exception 'not authorized';
  end if;

  if decision = 'reject' then
    update pairing_requests set status = 'rejected', decided_by_device_id = approver.device_id, decided_at = now()
     where id = pending.id;
    insert into family_events (household_id, actor_member_id, actor_device_id, kind, detail)
    values (approver.household_id, approver.member_id, approver.device_id, 'join_rejected',
            jsonb_build_object('requestId', pending.id, 'displayName', pending.display_name));
    return jsonb_build_object('status', 'rejected');
  end if;

  if invite.revoked_at is not null then raise exception 'invite was cancelled'; end if;

  if invite.created_by_member_id is not null then
    select * into inviter from members
     where id = invite.created_by_member_id
       and removed_at is null
       and (access_expires_at is null or access_expires_at > now());
    if not found or not (
      (pending.purpose = 'nursery_pairing' and inviter.access_role in ('owner', 'admin'))
      or (pending.purpose = 'member' and family_can_grant(inviter.access_role, invite.grant_role))
      or (pending.purpose = 'device' and (
        (inviter.id = invite.target_member_id and inviter.access_role <> 'sitter')
        or family_role_manages(inviter.access_role, target.access_role)
      ))
    ) then
      raise exception 'inviter no longer has access';
    end if;
  end if;

  if pending.purpose = 'device' then
    if target.id is null then raise exception 'member not found'; end if;
    joined_member_id := target.id;
    joined_role := target.access_role;
  else
    if pending.purpose = 'nursery_pairing' then
      -- Today's rule: with no active owner, the next phone the nursery
      -- approves becomes owner. An admin approving never mints an owner.
      joined_role := case when approver.kind = 'nursery' and not exists (
        select 1 from members
         where household_id = approver.household_id and access_role = 'owner' and removed_at is null
      ) then 'owner'::member_role else 'caregiver'::member_role end;
    else
      joined_role := invite.grant_role;
      if invite.grant_access_expires_at is not null and invite.grant_access_expires_at <= now() then
        raise exception 'access window has ended';
      end if;
    end if;

    insert into members (household_id, display_name, access_role, access_expires_at, invited_by_member_id)
    values (
      approver.household_id, pending.display_name, joined_role,
      case when pending.purpose = 'member' then invite.grant_access_expires_at end,
      invite.created_by_member_id
    ) returning id into joined_member_id;

    if pending.purpose = 'member' and coalesce(cardinality(invite.grant_nursery_ids), 0) > 0 then
      insert into member_nurseries (member_id, monitor_id)
      select joined_member_id, n.id from monitors n
       where n.id = any(invite.grant_nursery_ids)
         and n.household_id = approver.household_id
         and n.removed_at is null;
      if not found then raise exception 'no nursery in scope'; end if;
    end if;
  end if;

  -- Until the contract migration every member device keeps a home nursery,
  -- which old clients' media-token default uses. It must be one the member
  -- may watch.
  select coalesce(
    (select n.id from monitors n
      where n.id = pending.monitor_id and n.id in (select member_nursery_ids(joined_member_id))),
    (select n.id from monitors n
      where n.id in (select member_nursery_ids(joined_member_id))
      order by n.sort_order, n.created_at limit 1)
  ) into device_nursery;
  if device_nursery is null then raise exception 'no nursery in scope'; end if;

  insert into devices (household_id, monitor_id, member_id, display_name, kind, credential_hash)
  values (approver.household_id, device_nursery, joined_member_id, pending.display_name, 'member',
          pending.requested_credential_hash)
  returning id into joined_device_id;

  update pairing_requests set
    status = 'approved',
    approved_device_id = joined_device_id,
    created_member_id = joined_member_id,
    decided_by_device_id = approver.device_id,
    decided_at = now()
  where id = pending.id;

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
  values (approver.household_id, approver.member_id, approver.device_id,
          case when pending.purpose = 'device' then 'device_added' else 'member_joined' end,
          joined_member_id, joined_device_id,
          jsonb_build_object('accessRole', joined_role, 'label', invite.label));

  return jsonb_build_object(
    'status', 'approved',
    'deviceId', joined_device_id,
    'memberId', joined_member_id,
    'accessRole', joined_role,
    'role', legacy_member_role(joined_role)
  );
end;
$$;

create or replace function transfer_ownership(
  actor_device_id uuid,
  new_owner_member_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  target members%rowtype;
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' or actor.access_role <> 'owner' then raise exception 'not authorized'; end if;

  select * into target from members
   where id = new_owner_member_id and household_id = actor.household_id and removed_at is null
   for update;
  if not found then raise exception 'member not found'; end if;
  if target.id = actor.member_id then raise exception 'already the owner'; end if;
  if target.access_role not in ('admin', 'caregiver') then raise exception 'sitters cannot own a family'; end if;

  -- Demote first: the one-owner index is not deferrable.
  update members set access_role = 'admin' where id = actor.member_id;
  update members set access_role = 'owner', access_expires_at = null where id = target.id;
  -- The owner sees every nursery.
  delete from member_nurseries where member_id = target.id;

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'ownership_transferred', target.id, '{}');
  return jsonb_build_object('ownerMemberId', target.id);
end;
$$;

create or replace function change_member_role(
  actor_device_id uuid,
  changed_member_id uuid,
  next_role member_role,
  next_access_expires_at timestamptz
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  target members%rowtype;
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' then raise exception 'not authorized'; end if;
  if next_role = 'owner' then raise exception 'use transfer_ownership'; end if;

  select * into target from members
   where id = changed_member_id and household_id = actor.household_id and removed_at is null
   for update;
  if not found then raise exception 'member not found'; end if;
  if target.id = actor.member_id then raise exception 'not authorized'; end if;
  if not (family_role_manages(actor.access_role, target.access_role) and family_role_manages(actor.access_role, next_role)) then
    raise exception 'not authorized';
  end if;
  if next_role = 'sitter' and next_access_expires_at is not null and next_access_expires_at <= now() then
    raise exception 'access window has ended';
  end if;

  update members set
    access_role = next_role,
    access_expires_at = case when next_role = 'sitter' then next_access_expires_at end
  where id = target.id;
  -- Admins see every nursery; scoping applies to caregivers and sitters.
  if next_role = 'admin' then
    delete from member_nurseries where member_id = target.id;
  end if;

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'member_role_changed', target.id,
          jsonb_build_object('from', target.access_role, 'to', next_role, 'accessExpiresAt', next_access_expires_at));
  return jsonb_build_object('memberId', target.id, 'accessRole', next_role);
end;
$$;
