-- Restore the active content-addressed upload registry removed by migration 104.
-- Keep Creator assignment independent from the work's handler assignment.
begin;

create table if not exists public.creator_document_blobs (
  content_sha256 text primary key check (content_sha256 ~ '^[0-9a-f]{64}$'),
  file_size_bytes bigint not null check (file_size_bytes between 1 and 20971520),
  storage_bucket text not null check (storage_bucket = 'creator-private-documents'),
  storage_path text not null unique,
  created_at timestamptz not null default now(),
  check (storage_path = 'content-addressed/' || substr(content_sha256, 1, 2) || '/' || content_sha256)
);

alter table public.creator_document_blobs enable row level security;
revoke all on public.creator_document_blobs from public, anon, authenticated, service_role;
grant select, insert on public.creator_document_blobs to service_role;

create or replace function public.prevent_creator_document_blob_mutation()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  raise exception using errcode = '23514', message = 'Creator content-addressed blob registry is append-only';
end $$;
drop trigger if exists creator_document_blobs_immutable on public.creator_document_blobs;
create trigger creator_document_blobs_immutable
before update or delete on public.creator_document_blobs
for each row execute function public.prevent_creator_document_blob_mutation();
revoke all on function public.prevent_creator_document_blob_mutation() from public, anon, authenticated, service_role;

create or replace function public.register_creator_document_blob(
  p_content_sha256 text,
  p_file_size_bytes bigint,
  p_storage_bucket text,
  p_storage_path text
) returns public.creator_document_blobs
language plpgsql security invoker set search_path = '' as $$
declare saved public.creator_document_blobs%rowtype;
begin
  if p_content_sha256 !~ '^[0-9a-f]{64}$'
     or p_file_size_bytes not between 1 and 20971520
     or p_storage_bucket <> 'creator-private-documents'
     or p_storage_path <> 'content-addressed/' || substr(p_content_sha256, 1, 2) || '/' || p_content_sha256 then
    raise exception using errcode = '22023', message = 'Invalid content-addressed Creator document';
  end if;
  insert into public.creator_document_blobs(content_sha256, file_size_bytes, storage_bucket, storage_path)
    values (p_content_sha256, p_file_size_bytes, p_storage_bucket, p_storage_path)
    on conflict (content_sha256) do nothing;
  select * into saved from public.creator_document_blobs where content_sha256 = p_content_sha256;
  if saved.file_size_bytes <> p_file_size_bytes
     or saved.storage_bucket <> p_storage_bucket or saved.storage_path <> p_storage_path then
    raise exception using errcode = '23514', message = 'Creator document hash is already registered with different metadata';
  end if;
  return saved;
end $$;
revoke all on function public.register_creator_document_blob(text, bigint, text, text) from public, anon, authenticated;
grant execute on function public.register_creator_document_blob(text, bigint, text, text) to service_role;

create or replace function public.assign_creator_to_work_native(
  p_creator_work_id uuid,
  p_creator_profile_id uuid,
  p_creator_team text,
  p_assigned_by uuid default null::uuid
)
returns jsonb
language plpgsql
set search_path to ''
as $function$
declare
  work_row public.creator_works%rowtype;
  profile_row public.creator_profiles%rowtype;
  account_row public.creator_accounts%rowtype;
  reserved_work_number integer;
  assigned_at timestamptz := now();
  profile_snapshot jsonb;
begin
  if p_creator_team is null or p_creator_team not in ('SOCIAL', 'PERFORMANCE') then
    raise exception using errcode = '23514', message = 'Choose Social or Performance for this work';
  end if;
  select * into work_row from public.creator_works where id = p_creator_work_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator work not found'; end if;
  if work_row.creator_profile_id is not null then
    raise exception using errcode = '23514', message = 'A creator is already assigned to this work. Create a new work to select another creator.';
  end if;
  select * into profile_row from public.creator_profiles
  where id = p_creator_profile_id and merged_into_creator_profile_id is null for update;
  if not found then raise exception using errcode = 'P0002', message = 'Active creator profile not found'; end if;
  select * into account_row from public.creator_accounts
  where creator_profile_id = p_creator_profile_id and released_at is null for share;
  if not found then raise exception using errcode = '23514', message = 'Creator has no current Instagram account'; end if;
  update public.creator_profiles set last_work_number = last_work_number + 1
  where id = profile_row.id returning last_work_number into reserved_work_number;
  profile_snapshot := pg_catalog.to_jsonb(profile_row) || pg_catalog.jsonb_build_object(
    'instagram_username', account_row.instagram_username,
    'instagram_profile_url', account_row.instagram_profile_url,
    'followers_count', coalesce(account_row.followers_count, profile_row.followers_count),
    'creator_team', case when p_creator_team = 'PERFORMANCE' then 'MARKETING' else 'SOCIAL' end
  );
  -- Preserve work_row.assigned_team_member_id set by the Work List handler control.
  update public.creator_works set creator_profile_id = profile_row.id, creator_account_id = account_row.id,
    creator_team = p_creator_team, creator_assigned_at = assigned_at, creator_assigned_by = p_assigned_by,
    work_number = reserved_work_number, work_data = profile_snapshot, updated_at = assigned_at
  where id = work_row.id returning * into work_row;
  update public.creator_profiles set relationship_status = 'currently_working', updated_at = assigned_at where id = profile_row.id;
  return pg_catalog.to_jsonb(work_row);
end;
$function$;

create or replace function public.assign_creator_to_work(
  p_creator_work_id uuid,
  p_creator_profile_id uuid,
  p_creator_team text,
  p_assigned_by uuid default null::uuid
)
returns jsonb
language sql
set search_path to ''
as $function$
  select public.assign_creator_to_work_native(
    p_creator_work_id, p_creator_profile_id, p_creator_team, p_assigned_by
  );
$function$;

revoke all on function public.assign_creator_to_work_native(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.assign_creator_to_work_native(uuid, uuid, text, uuid) to service_role;
revoke all on function public.assign_creator_to_work(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.assign_creator_to_work(uuid, uuid, text, uuid) to service_role;

commit;
