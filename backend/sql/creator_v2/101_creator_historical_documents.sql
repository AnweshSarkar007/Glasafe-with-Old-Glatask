-- File-only attachments for completed historical Creator work.
-- These records do not create Execution, payable, approval, or notification rows.
begin;

create table if not exists public.creator_work_historical_documents (
  id uuid primary key default gen_random_uuid(),
  creator_work_id uuid not null references public.creator_works(id) on delete cascade,
  document_kind text not null check (document_kind in ('contract', 'invoice', 'other')),
  storage_bucket text not null default 'creator-private-documents'
    check (storage_bucket = 'creator-private-documents'),
  storage_path text not null check (btrim(storage_path) <> ''),
  file_name text not null check (btrim(file_name) <> ''),
  content_type text not null check (btrim(content_type) <> ''),
  file_size_bytes bigint not null check (file_size_bytes between 1 and 20971520),
  uploaded_by uuid references public.employee_users(id) on delete set null,
  uploaded_at timestamptz not null default now(),
  constraint creator_work_historical_documents_work_path_uidx
    unique (creator_work_id, document_kind, storage_bucket, storage_path)
);

create index if not exists creator_work_historical_documents_work_idx
  on public.creator_work_historical_documents(creator_work_id, document_kind, uploaded_at desc, id);

create or replace function public.guard_creator_work_historical_document_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare is_historical_work boolean;
begin
  select work.is_historical into is_historical_work
  from public.creator_works work
  where work.id = new.creator_work_id
  for key share;
  if not found then
    raise exception using errcode = 'P0002', message = 'Creator work not found';
  end if;
  if not coalesce(is_historical_work, false) then
    raise exception using errcode = '23514', message = 'Historical documents can only be attached to historical work';
  end if;
  return new;
end;
$$;

drop trigger if exists creator_work_historical_documents_guard on public.creator_work_historical_documents;
create trigger creator_work_historical_documents_guard
before insert on public.creator_work_historical_documents
for each row execute function public.guard_creator_work_historical_document_insert();

alter table public.creator_work_historical_documents enable row level security;
revoke all on public.creator_work_historical_documents from public, anon, authenticated, service_role;
grant select, insert on public.creator_work_historical_documents to service_role;
revoke all on function public.guard_creator_work_historical_document_insert() from public, anon, authenticated, service_role;

commit;
