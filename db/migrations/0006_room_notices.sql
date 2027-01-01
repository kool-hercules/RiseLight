-- Alerts of sound or motion in a room that no phone is watching: where to reach
-- each phone, what it chose for each room, and what was sent within the last hour.
-- Additive: three tables, two indexes, functions, and a trigger each on devices and
-- members. Nothing that exists changes, so handlers deployed before this migration
-- keep working. Only a family in NOTICE_HOUSEHOLDS gets rows here. The way back is
-- db/rollback/0006_room_notices.sql.
--
-- What a phone left here goes when it is unlinked or its person is removed (the
-- triggers), and otherwise within a day of losing access (forget_old_notices).

-- Give up rather than hold up every request behind us. Nothing is applied then.
set local lock_timeout = '3s';
-- All at once, in the order in which removing a person takes them. One after the other, as
-- the statements below would, a removal at this moment could fail.
lock table members, devices, monitors in share row exclusive mode;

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
  -- Counted apart, so that movement never uses up what sound may send.
  notice text not null check (notice in ('sound', 'motion')),
  created_at timestamptz not null default clock_timestamp(),
  -- Until then, the request that is sending it has it for itself. Null once it is over.
  sending_until timestamptz,
  done_at timestamptz,
  told_device_ids uuid[] not null default '{}'
);
create index room_notices_monitor_idx on room_notices(monitor_id, created_at);

-- The rooms this phone may watch now. None once it lost access, however that happened.
create function phone_rooms(phone_id uuid) returns setof uuid
language sql stable as $$
  select r.id
    from devices d
    join members m on m.id = d.member_id and m.removed_at is null
     and (m.access_expires_at is null or m.access_expires_at > now())
    join households h on h.id = d.household_id and h.deleted_at is null
    cross join lateral member_nursery_ids(m.id) as r(id)
   where d.id = phone_id and d.kind = 'member' and d.revoked_at is null
$$;

-- The phones that want to be told of this room, may watch it now, and can be
-- reached, and how soon each loses its access, if that is known.
create function notice_phones(nursery_id uuid)
returns table (device_id uuid, choice text, kind text, address text, ends_in_ms double precision)
language sql stable as $$
  select d.id, c.choice, a.kind, a.address, ceil(extract(epoch from m.access_expires_at - now()) * 1000)::double precision
    from notice_choices c
    join push_addresses a on a.device_id = c.device_id
    join devices d on d.id = c.device_id
    join members m on m.id = d.member_id
   where c.monitor_id = nursery_id
     and nursery_id in (select phone_rooms(d.id))
$$;

-- Forgets what these phones chose and where they are reached. Gives the rooms they had
-- chosen for. Always in this order: two that forget the same phone must not block each other.
create function forget_phones(phone_ids uuid[]) returns setof uuid
language plpgsql as $$
begin
  return query delete from notice_choices c where c.device_id = any(phone_ids) returning c.monitor_id;
  delete from push_addresses a where a.device_id = any(phone_ids);
end;
$$;

-- Forgets a phone that is unlinked, and all phones of a person who is removed, whatever
-- did it. `on delete cascade` never does: neither row is ever deleted. Ending the access
-- comes first: if this fails, that goes through, and forget_old_notices makes up for it.
create function forget_phone_notices() returns trigger
language plpgsql as $$
begin
  perform forget_phones(array(select d.id from devices d where d.id = new.id or d.member_id = new.id));
  return null;
exception when others then
  raise warning 'forgetting a phone''s notices failed: %', sqlstate;
  return null;
end;
$$;
create trigger devices_forget_notices
  after update on devices
  for each row when (old.revoked_at is null and new.revoked_at is not null)
  execute function forget_phone_notices();
create trigger members_forget_notices
  after update on members
  for each row when (old.removed_at is null and new.removed_at is not null)
  execute function forget_phone_notices();

-- Once a day: alerts older than an hour, and what is left of phones that lost access in
-- any other way (a room or a family that is gone), or saved it while being unlinked.
create function forget_old_notices() returns void
language sql as $$
  delete from room_notices where created_at <= now() - interval '1 hour';
  delete from notice_choices c where c.monitor_id not in (select phone_rooms(c.device_id));
  delete from push_addresses a where not exists (select phone_rooms(a.device_id));
$$;

-- Takes one alert for sending. 'send' with those already told in an earlier try,
-- 'busy' while another request sends it, 'done' if it was sent, and 'limited' once
-- the room had `maximum` of that kind within the hour. One that reached no phone
-- doesn't count.
create function take_room_notice(
  notice_id uuid,
  nursery_id uuid,
  kind text,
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
  end if;

  delete from room_notices where monitor_id = nursery_id and id <> notice_id and created_at <= clock_timestamp() - interval '1 hour';
  -- Where some phones were told already, the others still are.
  if coalesce(known.told_device_ids, '{}') = '{}' and (
    select count(*) from room_notices r
     where r.monitor_id = nursery_id and r.notice = kind and r.id <> notice_id
       and (r.told_device_ids <> '{}' or r.sending_until > clock_timestamp())
  ) >= maximum then
    return jsonb_build_object('status', 'limited');
  end if;
  insert into room_notices as r (id, monitor_id, notice, sending_until)
  values (notice_id, nursery_id, kind, clock_timestamp() + make_interval(secs => sending_seconds))
  on conflict (id) do update set sending_until = excluded.sending_until;
  return jsonb_build_object('status', 'send', 'told', to_jsonb(coalesce(known.told_device_ids, '{}')));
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
  -- One at a time: two devices may give the same address at once.
  perform pg_advisory_xact_lock(hashtext('save_push_address'));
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
