-- Takes db/migrations/0005_parent_sign_in.sql back:
--
--   DATABASE_URL=... npm run db:migrate -- --back 0005_parent_sign_in.sql
--
-- Only once no deployed handler uses sign-in any more. Switching sign-in off
-- needs none of this: remove the providers' settings instead.
--
-- At a quiet time, as for applying it: each may hold a lock for up to 3 s.
--
-- Nobody who has a linked device loses access. Accounts stay in the tables 0002
-- made for them, so applying 0005 again finds them connected.

set local lock_timeout = '3s';

-- Someone with no device left could only have come back by signing in. Without
-- it, an owner like that would keep the family from getting another.
select end_member(m.id, null, null, 'member_removed') from members m
 where m.removed_at is null and m.account_id is not null
   and not exists (select 1 from devices d where d.member_id = m.id and d.revoked_at is null);

drop function delete_account(uuid, text, text);
drop function sign_out_device(uuid);
drop function revoke_device_keep_member(uuid, uuid);
drop function revoke_lost_device(uuid, uuid);
drop function disconnect_account(uuid, uuid);
drop function connect_account(uuid, text, text, uuid);
drop function complete_sign_in(text, text, text, uuid);
drop function signed_in_device(text);
drop function member_can_return(uuid);
drop trigger members_forget_account on members;
drop trigger members_unlink_removed on members;
drop function forget_unlinked_account();
drop function unlink_removed_member();
drop function forget_unused_account(uuid);

-- Exactly as in 0002.
create or replace function retire_family_member(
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

drop function end_member(uuid, uuid, uuid, text);
drop index account_identities_one_per_account_idx;
drop table account_sign_ins;
