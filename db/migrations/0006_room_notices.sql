-- Alerts of sound or motion in a room that no phone is watching: where to reach
-- each phone, what it chose for each room, and what was sent within the last hour.
-- Additive: three tables, two indexes and three functions. Nothing that exists
-- changes, so handlers deployed before this migration keep working. Only a family
-- in NOTICE_HOUSEHOLDS gets rows here. The way back is
-- db/rollback/0006_room_notices.sql.

-- Give up rather than hold up every request behind us. Nothing is applied then.
set local lock_timeout = '3s';

create table push_addresses (
  device_id uuid primary key references devices(id) on delete cascade,
  -- Which push service it belongs to.
  kind text not null check (kind in ('apple')),
  address text not null check (length(address) between 1 and 2000),
  -- When the phone last gave it to us. Apple may call an older one gone.
  registered_at timestamptz not null default now(),
  -- One phone, also after it was linked again as a new device.
  unique (kind, address)
);

-- No row is Off.
create table notice_choices (
  device_id uuid not null references devices(id) on delete cascade,
  monitor_id uuid not null references monitors(id) on delete cascade,
  choice text not null check (choice in ('sound', 'sound and movement')),
  chosen_at timestamptz not null default now(),
  primary key (device_id, monitor_id)
);
create index notice_choices_monitor_idx on notice_choices(monitor_id);

-- Only so that nobody is told twice, and not too often. Older than an hour, they go.
create table room_notices (
  -- The iPad's own, the same each time it tries again.
  id uuid primary key,
  monitor_id uuid not null references monitors(id) on delete cascade,
  created_at timestamptz not null default clock_timestamp(),
  -- Until then, the request that is sending it has it for itself. Null once it is over.
  sending_until timestamptz,
  done_at timestamptz,
  told_device_ids uuid[] not null default '{}'
);
create index room_notices_monitor_idx on room_notices(monitor_id, created_at);

-- The phones that want to be told of this room, may watch it now, and can be
-- reached. Who lost access, however it happened, is not among them.
create function notice_phones(nursery_id uuid)
returns table (device_id uuid, choice text, kind text, address text)
language sql stable as $$
  select d.id, c.choice, a.kind, a.address
    from notice_choices c
    join devices d on d.id = c.device_id and d.kind = 'member' and d.revoked_at is null
    join push_addresses a on a.device_id = d.id
    join members m on m.id = d.member_id and m.removed_at is null
     and (m.access_expires_at is null or m.access_expires_at > now())
    join households h on h.id = d.household_id and h.deleted_at is null
   where c.monitor_id = nursery_id
     and nursery_id in (select member_nursery_ids(m.id))
$$;

-- Takes one alert for sending. 'send' with those already told in an earlier try,
-- 'busy' while another request sends it, 'done' if it was sent, and 'limited' once
-- the room had `maximum` within the hour.
create function take_room_notice(
  notice_id uuid,
  nursery_id uuid,
  maximum integer,
  sending_seconds integer
) returns jsonb
language plpgsql as $$
declare
  known room_notices%rowtype;
begin
  -- One at a time for each room, or two could both be the last one allowed.
  perform 1 from monitors where id = nursery_id for no key update;

  select * into known from room_notices where id = notice_id;
  if found then
    if known.monitor_id <> nursery_id or known.done_at is not null then return jsonb_build_object('status', 'done'); end if;
    if known.sending_until > clock_timestamp() then return jsonb_build_object('status', 'busy'); end if;
    update room_notices set sending_until = clock_timestamp() + make_interval(secs => sending_seconds) where id = notice_id;
    return jsonb_build_object('status', 'send', 'told', to_jsonb(known.told_device_ids));
  end if;

  delete from room_notices where monitor_id = nursery_id and created_at <= clock_timestamp() - interval '1 hour';
  if (select count(*) from room_notices where monitor_id = nursery_id) >= maximum then
    return jsonb_build_object('status', 'limited');
  end if;
  insert into room_notices (id, monitor_id, sending_until)
  values (notice_id, nursery_id, clock_timestamp() + make_interval(secs => sending_seconds));
  return jsonb_build_object('status', 'send', 'told', '[]'::jsonb);
end;
$$;

-- Saves where this phone is reached. Gives the rooms whose alerts change with it, by
-- family: this phone's, if it couldn't be reached before, and those of the device
-- that had the address until now (the same phone, linked earlier).
create function save_push_address(phone_id uuid, address_kind text, new_address text)
returns table (household_id uuid, nurseries uuid[])
language plpgsql as $$
declare
  changed uuid[];
begin
  with moved as (
    delete from push_addresses a
     where a.kind = address_kind and a.address = new_address and a.device_id <> phone_id
    returning a.device_id
  )
  select coalesce(array_agg(moved.device_id), '{}') into changed from moved;
  if not exists (select 1 from push_addresses a where a.device_id = phone_id) then
    changed := changed || phone_id;
  end if;
  insert into push_addresses as a (device_id, kind, address) values (phone_id, address_kind, new_address)
  on conflict (device_id) do update set kind = excluded.kind, address = excluded.address, registered_at = now();
  return query
    select n.household_id, array_agg(distinct n.id)
      from notice_choices c
      join monitors n on n.id = c.monitor_id and n.removed_at is null
     where c.device_id = any(changed)
     group by n.household_id;
end;
$$;
