-- Family access, expand phase. Additive only: every 0001 column, function
-- signature and client-visible behavior keeps working, so handlers deployed
-- before or after this migration and old iOS builds all run against it.
--
-- What it adds:
--   * Permissions move from devices to people: members.access_role
--     (owner, admin, caregiver, sitter). devices.kind says whether a device is
--     a nursery or a member's device. The legacy role columns are kept in
--     sync by triggers until the contract migration drops them.
--   * Optional sign-in groundwork: accounts plus account_identities
--     (provider + subject, Google and Apple), linked from members.account_id.
--     Pairing never requires an account.
--   * Generalized invites and join requests, an activity log, nursery scoping.
--   * The family functions (decide_join_request, revoke_device, remove_member,
--     leave_family, transfer_ownership, change_member_role, expire_sitters).
--     decide_monitor_pairing and revoke_monitor_device keep their signatures
--     and now run on the member model.
--   * No count caps: decide_monitor_pairing ignores its maximum_viewers
--     argument (kept so the signature older handlers call still exists).
--     Abuse protection is rate limits on invites and pairing (handlers).
--
-- The migrator runs this file in one transaction. Backfill happens before the
-- not-null and unique constraints are created, so data that breaks an
-- invariant aborts the whole migration instead of half-applying it.
--
-- Verify on a Neon branch first: scripts/verify-family-access.mjs.

create type member_role as enum ('owner', 'admin', 'caregiver', 'sitter');
create type device_kind as enum ('nursery', 'member');
create type invite_purpose as enum ('nursery_pairing', 'member', 'device', 'nursery_claim');

-- Legacy role a member's devices report to older clients: owner and admin can
-- manage (old bundles show management UI for 'owner'), the rest only watch.
create function legacy_member_role(access member_role) returns monitor_device_role
language sql immutable as $$
  select case when access in ('owner', 'admin') then 'owner'::monitor_device_role else 'viewer'::monitor_device_role end
$$;

-- The role model, mirrored by netlify/functions/_lib/permissions.ts (a test
-- compares the two). Owner manages everyone else; admins manage caregivers
-- and sitters only; caregivers and sitters manage nobody.
create function family_role_manages(actor member_role, target member_role) returns boolean
language sql immutable as $$
  select case actor
    when 'owner' then target <> 'owner'
    when 'admin' then target in ('caregiver', 'sitter')
    else false
  end
$$;

-- Which roles a member may invite. Never owner (ownership is transferred).
create function family_can_grant(actor member_role, granted member_role) returns boolean
language sql immutable as $$
  select granted <> 'owner' and family_role_manages(actor, granted)
$$;

-- 64 random hex digits from two v4 UUIDs, as URL-safe base64.
create function new_monitor_room_name() returns text
language sql volatile as $$
  select 'monitor-' || rtrim(translate(encode(decode(
    replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''), 'hex'
  ), 'base64'), '+/', '-_'), '=')
$$;

-- Families -------------------------------------------------------------------

alter table households
  add column display_name text not null default 'Our family' check (length(display_name) between 1 and 60),
  add column deleted_at timestamptz;

alter table monitors
  add column sort_order integer not null default 0,
  add column removed_at timestamptz;

-- Optional accounts ------------------------------------------------------------

-- A person who chose to sign in. One account can hold one identity per
-- provider (e.g. Google and Apple) and be a member of several families.
create table accounts (
  id uuid primary key default gen_random_uuid(),
  display_name text,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table account_identities (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references accounts(id) on delete cascade,
  provider text not null check (provider in ('google', 'apple')),
  -- The provider's stable user id (OIDC `sub`), never the email.
  subject text not null check (length(subject) between 1 and 255),
  email text,
  email_verified boolean not null default false,
  -- Apple's "Hide My Email" relay address.
  email_is_private_relay boolean not null default false,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  unique (provider, subject),
  unique (account_id, provider)
);

-- Members ----------------------------------------------------------------------

alter table members
  add column access_role member_role,
  add column access_expires_at timestamptz,
  add column removed_at timestamptz,
  add column removed_by_member_id uuid references members(id) on delete set null,
  add column invited_by_member_id uuid references members(id) on delete set null,
  add column account_id uuid references accounts(id) on delete set null,
  add constraint members_expiry_only_for_sitters check (access_expires_at is null or access_role = 'sitter');

-- Scoping. No rows for a member means every nursery in the family.
create table member_nurseries (
  member_id uuid not null references members(id) on delete cascade,
  monitor_id uuid not null references monitors(id) on delete cascade,
  primary key (member_id, monitor_id)
);

-- Devices ----------------------------------------------------------------------

alter table devices
  add column kind device_kind,
  add column revoked_by_member_id uuid references members(id) on delete set null,
  -- From the X-RiseLight-Client header. legacy_client_seen_at is the last
  -- authenticated request without it; the contract migration waits until no
  -- active device has one in 30 days.
  add column client_version text,
  add column client_version_seen_at timestamptz,
  add column legacy_client_seen_at timestamptz;

-- Invites and join requests ----------------------------------------------------

alter table pairing_invites
  add column purpose invite_purpose not null default 'nursery_pairing',
  add column created_by_member_id uuid references members(id) on delete set null,
  add column grant_role member_role check (grant_role is null or grant_role <> 'owner'),
  add column grant_nursery_ids uuid[],
  add column grant_access_expires_at timestamptz,
  add column target_member_id uuid references members(id) on delete cascade,
  add column label text check (label is null or length(label) between 1 and 40),
  add column short_code_hash text unique,
  add column revoked_at timestamptz,
  alter column monitor_id drop not null,
  add constraint pairing_invites_purpose_shape check (
    (purpose not in ('nursery_pairing', 'nursery_claim') or monitor_id is not null)
    and (purpose <> 'member' or grant_role is not null)
    and (purpose <> 'device' or target_member_id is not null)
    and (grant_access_expires_at is null or grant_role = 'sitter')
  );

alter table pairing_requests
  add column purpose invite_purpose not null default 'nursery_pairing',
  add column device_kind device_kind not null default 'member',
  add column expires_at timestamptz,
  add column created_member_id uuid references members(id) on delete set null;

-- Activity log -------------------------------------------------------------------

create table family_events (
  id bigint generated always as identity primary key,
  household_id uuid not null references households(id) on delete cascade,
  at timestamptz not null default now(),
  actor_member_id uuid references members(id) on delete set null,
  actor_device_id uuid references devices(id) on delete set null,
  kind text not null,
  subject_member_id uuid references members(id) on delete set null,
  subject_device_id uuid references devices(id) on delete set null,
  detail jsonb not null default '{}'
);

create index family_events_household_idx on family_events(household_id, at desc);

-- Backfill -----------------------------------------------------------------------

update devices set kind = case when role = 'monitor' then 'nursery'::device_kind else 'member'::device_kind end;

-- Today's viewer cannot manage anything, which is exactly a caregiver.
update members set access_role = case when role = 'owner' then 'owner'::member_role else 'caregiver'::member_role end;

-- Revoking a device never touched its member, so members of fully revoked
-- (or deviceless) phones are still "active". Mark them removed when their
-- last device was revoked.
update members m set removed_at = coalesce(gone.last_revoked_at, m.created_at)
  from (
    select m2.id, max(d.revoked_at) as last_revoked_at
      from members m2
      left join devices d on d.member_id = m2.id
     group by m2.id
    having count(d.id) filter (where d.revoked_at is null) = 0
  ) gone
 where gone.id = m.id;

update pairing_invites i set created_by_member_id = d.member_id
  from devices d
 where d.id = i.created_by_device_id and d.member_id is not null;

-- 30 minutes was the fixed request lifetime (PAIRING_REQUEST_LIFETIME_SECONDS).
update pairing_requests set expires_at = created_at + interval '30 minutes';

update pairing_requests r set created_member_id = d.member_id
  from devices d
 where d.id = r.approved_device_id;

-- The 0001 identity scaffold was never written by any code. Move any row that
-- exists anyway into the accounts model; the legacy columns stay as they are.
do $$
declare
  legacy record;
  created_account uuid;
begin
  for legacy in
    select id, display_name, identity_provider, identity_subject
      from members
     where identity_provider is not null and identity_subject is not null
  loop
    insert into accounts (display_name) values (legacy.display_name) returning id into created_account;
    insert into account_identities (account_id, provider, subject)
      values (created_account, legacy.identity_provider, legacy.identity_subject);
    update members set account_id = created_account where id = legacy.id;
  end loop;
end;
$$;

-- Fail loudly, with the households named, rather than on an index error.
do $$
declare
  conflicted text;
begin
  select string_agg(household_id::text, ', ') into conflicted from (
    select household_id from members
     where access_role = 'owner' and removed_at is null
     group by household_id having count(*) > 1
  ) owners;
  if conflicted is not null then
    raise exception 'family access migration: households with more than one active owner: %', conflicted;
  end if;

  select string_agg(monitor_id::text, ', ') into conflicted from (
    select monitor_id from devices
     where kind = 'nursery' and revoked_at is null
     group by monitor_id having count(*) > 1
  ) nurseries;
  if conflicted is not null then
    raise exception 'family access migration: nurseries with more than one active nursery device: %', conflicted;
  end if;
end;
$$;

-- Constraints, after the backfill ----------------------------------------------------

alter table devices
  alter column kind set not null,
  add constraint devices_kind_matches_role check ((kind = 'nursery') = (role = 'monitor'));

alter table members alter column access_role set not null;

alter table pairing_requests
  alter column expires_at set default now() + interval '30 minutes',
  alter column expires_at set not null;

create unique index members_one_owner_idx on members(household_id)
  where access_role = 'owner' and removed_at is null;
create unique index devices_one_nursery_device_idx on devices(monitor_id)
  where kind = 'nursery' and revoked_at is null;
-- One account is at most one active member of a family.
create unique index members_one_account_per_family_idx on members(household_id, account_id)
  where account_id is not null and removed_at is null;

create index members_household_active_idx on members(household_id) where removed_at is null;
create index members_access_expiry_idx on members(access_expires_at) where access_expires_at is not null and removed_at is null;
create index devices_member_active_idx on devices(member_id) where revoked_at is null;
create index pairing_requests_pending_idx on pairing_requests(household_id, expires_at) where status = 'pending';

-- Legacy columns stay in sync -------------------------------------------------------
--
-- Handlers deployed before this migration insert members and devices with
-- only the legacy role; new code writes only access_role / kind. Either way
-- both are filled, so either generation of handler code reads correct data.

create function sync_member_roles() returns trigger
language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    if new.access_role is null then
      new.access_role := case when new.role = 'owner' then 'owner'::member_role else 'caregiver'::member_role end;
    end if;
  elsif new.access_role is not distinct from old.access_role and new.role is distinct from old.role then
    -- Only legacy code changes members.role alone.
    new.access_role := case when new.role = 'owner' then 'owner'::member_role else 'caregiver'::member_role end;
  end if;
  new.role := legacy_member_role(new.access_role);
  return new;
end;
$$;

create trigger members_sync_roles
  before insert or update of role, access_role on members
  for each row execute function sync_member_roles();

create function sync_device_roles() returns trigger
language plpgsql as $$
begin
  if new.kind is null then
    new.kind := case when new.role = 'monitor' then 'nursery'::device_kind else 'member'::device_kind end;
  end if;
  if new.kind = 'nursery' then
    new.role := 'monitor';
  else
    new.role := coalesce(
      (select legacy_member_role(access_role) from members where id = new.member_id),
      new.role
    );
  end if;
  return new;
end;
$$;

-- Not on every update: authenticate() touches last_seen_at on each request.
create trigger devices_sync_roles
  before insert or update of kind, role, member_id on devices
  for each row execute function sync_device_roles();

create function sync_member_device_roles() returns trigger
language plpgsql as $$
begin
  update devices set role = legacy_member_role(new.access_role)
   where member_id = new.id and kind = 'member' and role is distinct from legacy_member_role(new.access_role);
  return null;
end;
$$;

create trigger members_sync_device_roles
  after update of access_role on members
  for each row execute function sync_member_device_roles();

-- Shared helpers for the family functions -------------------------------------------

create type family_actor as (
  device_id uuid,
  household_id uuid,
  kind device_kind,
  member_id uuid,
  access_role member_role
);

-- Takes the household row lock (which serializes every family change), then
-- resolves the acting device under it, so a device revoked or a member removed
-- a moment earlier cannot act.
create function lock_family_actor(acting_device_id uuid) returns family_actor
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
     and (d.kind = 'nursery' or (m.removed_at is null and (m.access_expires_at is null or m.access_expires_at > now())));
  if not found then raise exception 'not authorized'; end if;
  return actor;
end;
$$;

-- Nurseries a member can watch: every live nursery in the family unless the
-- member is scoped to some.
create function member_nursery_ids(scoped_member_id uuid) returns setof uuid
language sql stable as $$
  select n.id
    from monitors n
    join members m on m.household_id = n.household_id
   where m.id = scoped_member_id
     and n.removed_at is null
     and (
       not exists (select 1 from member_nurseries s where s.member_id = m.id)
       or exists (select 1 from member_nurseries s where s.member_id = m.id and s.monitor_id = n.id)
     )
$$;

-- Gives each nursery a new room and returns the old names, so the caller can
-- close them after commit. A revoked device's leftover media token then only
-- opens an empty room.
create function rotate_nursery_rooms(nursery_ids uuid[]) returns text[]
language plpgsql as $$
declare
  previous text[];
begin
  with old as (
    select id, room_name from monitors where id = any(nursery_ids) for update
  ), rotated as (
    update monitors n set room_name = new_monitor_room_name()
      from old where n.id = old.id
    returning old.room_name
  )
  select coalesce(array_agg(room_name order by room_name), '{}') into previous from rotated;
  return previous;
end;
$$;

-- Removes a member: revokes their devices, cancels invites they made or that
-- target them, rejects the pending requests those invites produced, rotates
-- every room they could watch and logs it. Callers hold the household lock
-- and have already checked permission.
create function retire_family_member(
  retired_member_id uuid,
  actor_member_id uuid,
  actor_device_id uuid,
  event_kind text
) returns text[]
language plpgsql as $$
declare
  household uuid;
  nurseries uuid[];
  rooms text[];
begin
  select household_id into household from members where id = retired_member_id;
  select coalesce(array_agg(id), '{}') into nurseries from member_nursery_ids(retired_member_id) as id;

  update members set removed_at = now(), removed_by_member_id = actor_member_id
   where id = retired_member_id and removed_at is null;
  update devices set revoked_at = now(), revoked_by_member_id = actor_member_id
   where member_id = retired_member_id and revoked_at is null;

  update pairing_requests r set status = 'rejected', decided_at = now(), decided_by_device_id = actor_device_id
    from pairing_invites i
   where i.id = r.invite_id and r.status = 'pending'
     and (i.created_by_member_id = retired_member_id or i.target_member_id = retired_member_id);
  update pairing_invites set revoked_at = now()
   where (created_by_member_id = retired_member_id or target_member_id = retired_member_id)
     and consumed_at is null and revoked_at is null and expires_at > now();

  rooms := rotate_nursery_rooms(nurseries);

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (household, actor_member_id, actor_device_id, event_kind, retired_member_id, '{}');
  return rooms;
end;
$$;

-- Family functions ---------------------------------------------------------------

-- Approve or reject a join request. Runs under the household lock. There are
-- no member or device count caps; abuse is bounded by rate limits on invite
-- creation and redemption.
--
-- Who may decide:
--   nursery_pairing  the nursery device, the owner or an admin. The first
--                    member approved in a family becomes owner, later ones
--                    caregivers (today's rule).
--   member           the nursery device, or an owner/admin allowed to grant
--                    the invite's role.
--   device           the target member themself, a member who manages them,
--                    or the nursery device. Adds a phone to that member.
--   nursery_claim    not yet (multiple-nurseries phase).
-- On approval the invite must not be cancelled and its creator, if a member,
-- must still be active and still allowed to grant what it grants.
create function decide_join_request(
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
     where id = invite.target_member_id and household_id = approver.household_id and removed_at is null;
  end if;

  if not (
    approver.kind = 'nursery'
    or (pending.purpose = 'nursery_pairing' and approver.access_role in ('owner', 'admin'))
    or (pending.purpose = 'member' and family_can_grant(approver.access_role, invite.grant_role))
    or (pending.purpose = 'device' and target.id is not null and (
      target.id = approver.member_id or family_role_manages(approver.access_role, target.access_role)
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
        inviter.id = invite.target_member_id or family_role_manages(inviter.access_role, target.access_role)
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
      joined_role := case when exists (
        select 1 from members
         where household_id = approver.household_id and access_role = 'owner' and removed_at is null
      ) then 'caregiver'::member_role else 'owner'::member_role end;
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

-- Revoke one member device. The member stays. Anyone may revoke their own
-- devices (including the one making the call); the owner and admins may
-- revoke devices of members they manage; the nursery device may revoke any
-- member device (today's physical-presence power). Returns the old room
-- names of every nursery that device could watch.
create function revoke_device(
  actor_device_id uuid,
  target_device_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  target devices%rowtype;
  owner_of_target members%rowtype;
  rooms text[];
begin
  actor := lock_family_actor(actor_device_id);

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

  update devices set revoked_at = now(), revoked_by_member_id = actor.member_id where id = target.id;
  rooms := rotate_nursery_rooms(array(select member_nursery_ids(target.member_id)));

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, subject_device_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'device_revoked', target.member_id, target.id, '{}');

  return jsonb_build_object('previousRooms', to_jsonb(rooms), 'selfRevoked', target.id = actor.device_id);
end;
$$;

-- Remove another person from the family. Owner: anyone but themself. Admin:
-- caregivers and sitters. The owner cannot be removed (transfer first).
create function remove_member(
  actor_device_id uuid,
  removed_member_id uuid
) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
  target members%rowtype;
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' then raise exception 'not authorized'; end if;

  select * into target from members
   where id = removed_member_id and household_id = actor.household_id and removed_at is null
   for update;
  if not found then raise exception 'member not found'; end if;
  if target.id = actor.member_id then raise exception 'use leave_family to leave'; end if;
  if not family_role_manages(actor.access_role, target.access_role) then raise exception 'not authorized'; end if;

  return jsonb_build_object('previousRooms', to_jsonb(
    retire_family_member(target.id, actor.member_id, actor.device_id, 'member_removed')
  ));
end;
$$;

-- Leave the family from one of your own devices. The owner must transfer
-- ownership first.
create function leave_family(actor_device_id uuid) returns jsonb
language plpgsql as $$
declare
  actor family_actor;
begin
  actor := lock_family_actor(actor_device_id);
  if actor.kind <> 'member' then raise exception 'not authorized'; end if;
  if actor.access_role = 'owner' then raise exception 'owner must transfer ownership first'; end if;

  return jsonb_build_object('previousRooms', to_jsonb(
    retire_family_member(actor.member_id, actor.member_id, actor.device_id, 'member_left')
  ));
end;
$$;

-- Owner only. The new owner must be an admin or caregiver; the old owner
-- becomes an admin.
create function transfer_ownership(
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

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'ownership_transferred', target.id, '{}');
  return jsonb_build_object('ownerMemberId', target.id);
end;
$$;

-- Change another member's role. Only the owner can make, unmake or change an
-- admin; admins can only move people between caregiver and sitter. Nobody
-- becomes owner this way (transfer_ownership). A sitter's access may end at
-- next_access_expires_at; other roles never expire.
create function change_member_role(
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

  insert into family_events (household_id, actor_member_id, actor_device_id, kind, subject_member_id, detail)
  values (actor.household_id, actor.member_id, actor.device_id, 'member_role_changed', target.id,
          jsonb_build_object('from', target.access_role, 'to', next_role, 'accessExpiresAt', next_access_expires_at));
  return jsonb_build_object('memberId', target.id, 'accessRole', next_role);
end;
$$;

-- Scheduled: removes sitters whose access window has ended. authenticate()
-- already refuses them new media tokens; this revokes their devices and
-- rotates the rooms so live connections drop too.
create function expire_sitters() returns jsonb
language plpgsql as $$
declare
  household uuid;
  expired record;
  rooms text[] := '{}';
  expired_count integer := 0;
begin
  for household in
    select distinct household_id from members
     where access_expires_at <= now() and removed_at is null
  loop
    perform 1 from households where id = household for update;
    for expired in
      select id from members
       where household_id = household and access_expires_at <= now() and removed_at is null
       for update
    loop
      rooms := rooms || retire_family_member(expired.id, null, null, 'sitter_expired');
      expired_count := expired_count + 1;
    end loop;
  end loop;
  return jsonb_build_object('expiredMembers', expired_count, 'previousRooms', to_jsonb(rooms));
end;
$$;

-- Legacy entry points, same signatures --------------------------------------------

-- Handlers deployed before this migration call these. maximum_viewers and
-- request_lifetime_seconds are ignored: there is no device cap any more, and
-- every request carries its own expires_at (30 minutes for these).
create or replace function decide_monitor_pairing(
  pairing_request_id uuid,
  approver_device_id uuid,
  decision text,
  maximum_viewers integer,
  request_lifetime_seconds integer
) returns jsonb
language plpgsql as $$
begin
  return decide_join_request(pairing_request_id, approver_device_id, decision);
end;
$$;

-- Today's family-sheet revoke: the nursery, owner or an admin revokes someone
-- else's device. Members and devices are still one-to-one for every family
-- paired this way, so when the device is that member's last one the member is
-- removed too, which keeps today's rule that the next approved device becomes
-- owner after the owner's phone is revoked. next_room_name is ignored: every
-- room the device could watch is rotated. previousRoom is the device's home
-- nursery room, for handlers that close only one.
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
  else
    rooms := retire_family_member(target.member_id, actor.member_id, actor.device_id, 'member_removed');
  end if;

  return jsonb_build_object('previousRoom', home_room, 'previousRooms', to_jsonb(rooms));
end;
$$;
