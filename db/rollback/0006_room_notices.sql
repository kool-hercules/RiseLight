-- Takes db/migrations/0006_room_notices.sql back:
--
--   DATABASE_URL=... npm run db:migrate -- --back 0006_room_notices.sql
--
-- Only while no family is in NOTICE_HOUSEHOLDS: nothing asks for these tables then.
-- What phones chose, and where they are reached, is gone after it.

set local lock_timeout = '3s';
-- In the order in which removing a person takes them, so that none fails at this moment.
lock table members, devices, monitors in access exclusive mode;

drop trigger devices_forget_notices on devices;
drop trigger members_forget_notices on members;
drop function forget_phone_notices();
drop function forget_phones(uuid[]);
drop function forget_old_notices();
drop function save_push_address(uuid, text, text);
drop function take_room_notice(uuid, uuid, text, integer, integer);
drop function notice_phones(uuid);
drop function phone_rooms(uuid);
drop table room_notices;
drop table notice_choices;
drop table push_addresses;
