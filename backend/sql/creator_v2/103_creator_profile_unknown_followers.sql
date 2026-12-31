-- Historical creator snapshots may not contain a follower count.
-- Preserve unknown as NULL instead of importing it as a fabricated zero.
begin;

alter table public.creator_profiles
  alter column followers_count drop not null;

commit;
