-- RiseLight live monitor schema. Plain Postgres 14+ (Neon in production). Netlify Functions are the only client: they connect with the
-- database owner role, so there are no row-level policies or client grants.
--
-- Apply with `DATABASE_URL=... npm run db:migrate`.
--
-- Every multi-row write that must be atomic lives in a single statement or a
-- plpgsql function, because the serverless HTTP driver has no interactive
-- transactions.

create type monitor_device_role as enum ('monitor', 'owner', 'viewer');
create type pairing_request_status as enum ('pending', 'approved', 'rejected');

create table households (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now()
);

create table monitors (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  -- Rotated on every revocation so a revoked device's still-valid media
  -- token only opens an empty room.
  room_name text not null unique,
  display_name text not null default 'Nursery',
  created_at timestamptz not null default now()
);

-- A person. Kept separate from devices so a later sign-in provider (e.g.
-- Google) can own several devices without touching the monitor code.
create table members (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  display_name text not null,
  role monitor_device_role not null check (role in ('owner', 'viewer')),
  identity_provider text,
  identity_subject text,
  created_at timestamptz not null default now(),
  unique (identity_provider, identity_subject)
);

create table devices (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  monitor_id uuid not null references monitors(id) on delete cascade,
  member_id uuid references members(id) on delete cascade,
  display_name text not null,
  role monitor_device_role not null,
  credential_hash text not null unique,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  check ((role = 'monitor' and member_id is null) or (role <> 'monitor' and member_id is not null))
);

create table pairing_invites (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  monitor_id uuid not null references monitors(id) on delete cascade,
  created_by_device_id uuid not null references devices(id) on delete cascade,
  invite_hash text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create table pairing_requests (
  id uuid primary key default gen_random_uuid(),
  invite_id uuid not null unique references pairing_invites(id) on delete cascade,
  household_id uuid not null references households(id) on delete cascade,
  monitor_id uuid not null references monitors(id) on delete cascade,
  display_name text not null,
  requested_credential_hash text not null,
  status pairing_request_status not null default 'pending',
  fingerprint text not null,
  approved_device_id uuid references devices(id) on delete set null,
  decided_by_device_id uuid references devices(id) on delete set null,
  decided_at timestamptz,
  created_at timestamptz not null default now()
);

create table api_rate_limits (
  key text primary key,
  window_started_at timestamptz not null,
  hits integer not null default 1
);

create index devices_household_active_idx on devices(household_id) where revoked_at is null;
create index pairing_invites_lookup_idx on pairing_invites(invite_hash, expires_at) where consumed_at is null;
create index pairing_requests_household_idx on pairing_requests(household_id, status);

create function consume_monitor_rate_limit(
  rate_key text,
  window_seconds integer,
  maximum_hits integer
) returns boolean
language plpgsql
as $$
declare
  allowed boolean;
begin
  insert into api_rate_limits as limits (key, window_started_at, hits)
  values (rate_key, now(), 1)
  on conflict (key) do update
    set window_started_at = case
          when limits.window_started_at < now() - make_interval(secs => window_seconds) then now()
          else limits.window_started_at
        end,
        hits = case
          when limits.window_started_at < now() - make_interval(secs => window_seconds) then 1
          else limits.hits + 1
        end
  returning hits <= maximum_hits into allowed;
  return allowed;
end;
$$;

-- Approve or reject a pending pairing request. The household row lock
-- serializes concurrent approvals so the owner assignment and the viewer
-- limit cannot race.
create function decide_monitor_pairing(
  pairing_request_id uuid,
  approver_device_id uuid,
  decision text,
  maximum_viewers integer,
  request_lifetime_seconds integer
) returns jsonb
language plpgsql
as $$
declare
  pending pairing_requests%rowtype;
  approver devices%rowtype;
  assigned_role monitor_device_role;
  created_member_id uuid;
  created_device_id uuid;
begin
  if decision not in ('approve', 'reject') then raise exception 'invalid pairing decision'; end if;

  select * into approver
    from devices
    where id = approver_device_id
      and revoked_at is null
      and role in ('monitor', 'owner');
  if not found then raise exception 'not authorized'; end if;

  perform 1 from households where id = approver.household_id for update;

  select * into pending
    from pairing_requests
    where id = pairing_request_id
      and household_id = approver.household_id
      and status = 'pending'
      and created_at > now() - make_interval(secs => request_lifetime_seconds)
    for update;
  if not found then raise exception 'pairing request is not pending'; end if;

  if decision = 'reject' then
    update pairing_requests set
      status = 'rejected',
      decided_by_device_id = approver.id,
      decided_at = now()
    where id = pending.id;
    return jsonb_build_object('status', 'rejected');
  end if;

  if (
    select count(*) from devices
    where household_id = approver.household_id and role <> 'monitor' and revoked_at is null
  ) >= maximum_viewers then
    raise exception 'viewer limit reached';
  end if;

  -- The first active family device owns the household. If the owner was
  -- revoked, the next approved device takes ownership.
  assigned_role := case when exists (
    select 1 from devices
    where household_id = approver.household_id and role = 'owner' and revoked_at is null
  ) then 'viewer'::monitor_device_role else 'owner'::monitor_device_role end;

  insert into members (household_id, display_name, role)
  values (approver.household_id, pending.display_name, assigned_role)
  returning id into created_member_id;

  insert into devices (
    household_id, monitor_id, member_id, display_name, role, credential_hash
  ) values (
    approver.household_id, pending.monitor_id, created_member_id,
    pending.display_name, assigned_role, pending.requested_credential_hash
  ) returning id into created_device_id;

  update pairing_requests set
    status = 'approved',
    approved_device_id = created_device_id,
    decided_by_device_id = approver.id,
    decided_at = now()
  where id = pending.id;

  return jsonb_build_object('status', 'approved', 'deviceId', created_device_id, 'role', assigned_role);
end;
$$;

-- Revoke a family device and rotate the monitor's media room in one step.
-- Returns the previous room name so the caller can close it, which drops
-- every connected participant; authorized devices rejoin the new room.
create function revoke_monitor_device(
  actor_device_id uuid,
  target_device_id uuid,
  next_room_name text
) returns jsonb
language plpgsql
as $$
declare
  actor devices%rowtype;
  target devices%rowtype;
  previous_room text;
begin
  select * into actor
    from devices
    where id = actor_device_id
      and revoked_at is null
      and role in ('monitor', 'owner');
  if not found then raise exception 'not authorized'; end if;
  if actor_device_id = target_device_id then raise exception 'cannot revoke current device'; end if;

  select * into target
    from devices
    where id = target_device_id
      and household_id = actor.household_id
      and role <> 'monitor'
      and revoked_at is null
    for update;
  if not found then raise exception 'device not found'; end if;

  update devices set revoked_at = now() where id = target.id;

  select room_name into previous_room from monitors where id = target.monitor_id for update;
  update monitors set room_name = next_room_name where id = target.monitor_id;

  return jsonb_build_object('previousRoom', previous_room);
end;
$$;
