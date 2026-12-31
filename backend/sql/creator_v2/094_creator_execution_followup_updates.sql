-- Keep the original Execution confirmation immutable while allowing later
-- execution details and supplemental contract files to be recorded.
begin;

create table if not exists public.creator_work_execution_followups (
  id uuid primary key default gen_random_uuid(),
  creator_work_id uuid not null references public.creator_work_executions(creator_work_id) on delete restrict,
  revision integer not null check (revision > 0),
  no_product boolean not null default false,
  execution_link text,
  execution_video_links jsonb not null default '[]'::jsonb
    check (jsonb_typeof(execution_video_links) = 'array' and jsonb_array_length(execution_video_links) <= 20),
  execution_date date,
  products jsonb not null default '[]'::jsonb
    check (jsonb_typeof(products) = 'array' and jsonb_array_length(products) <= 50),
  dispatch_address text,
  courier_name text,
  awb text,
  dispatch_date date,
  updated_by uuid references public.employee_users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (creator_work_id, revision),
  constraint creator_work_execution_followup_no_product_check check (
    not no_product or (
      jsonb_array_length(products) = 0 and dispatch_address is null
      and courier_name is null and awb is null and dispatch_date is null
    )
  )
);

create index if not exists creator_work_execution_followups_latest_idx
  on public.creator_work_execution_followups(creator_work_id, revision desc);

create table if not exists public.creator_work_execution_contract_updates (
  id uuid primary key default gen_random_uuid(),
  creator_work_id uuid not null references public.creator_work_executions(creator_work_id) on delete restrict,
  storage_bucket text not null default 'creator-private-documents',
  file_name text not null,
  storage_path text not null,
  content_type text not null default 'application/octet-stream',
  file_size_bytes bigint check (file_size_bytes between 1 and 20971520),
  uploaded_by uuid references public.employee_users(id) on delete set null,
  uploaded_at timestamptz not null default now()
);

create index if not exists creator_work_execution_contract_updates_work_idx
  on public.creator_work_execution_contract_updates(creator_work_id, uploaded_at, id);

create or replace function public.guard_creator_work_execution_followup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state text;
  v_archived_at timestamptz;
begin
  if tg_op <> 'INSERT' then
    raise exception using errcode = '23514', message = 'Execution detail updates are append-only';
  end if;
  select e.state, w.archived_at into v_state, v_archived_at
  from public.creator_work_executions e
  join public.creator_works w on w.id = e.creator_work_id
  where e.creator_work_id = new.creator_work_id
  for update of e, w;
  if not found or v_state <> 'confirmed' then
    raise exception using errcode = '23514', message = 'Execution must be confirmed before later details can be added';
  end if;
  if v_archived_at is not null then
    raise exception using errcode = '23514', message = 'Archived work is read-only';
  end if;
  return new;
end;
$$;

drop trigger if exists creator_work_execution_followup_guard on public.creator_work_execution_followups;
create trigger creator_work_execution_followup_guard
before insert or update or delete on public.creator_work_execution_followups
for each row execute function public.guard_creator_work_execution_followup();

create or replace function public.guard_creator_work_execution_contract_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state text;
  v_archived_at timestamptz;
  v_count bigint;
begin
  if tg_op <> 'INSERT' then
    raise exception using errcode = '23514', message = 'Execution contract updates are append-only';
  end if;
  select e.state, w.archived_at into v_state, v_archived_at
  from public.creator_work_executions e
  join public.creator_works w on w.id = e.creator_work_id
  where e.creator_work_id = new.creator_work_id
  for update of e, w;
  if not found or v_state <> 'confirmed' then
    raise exception using errcode = '23514', message = 'Execution must be confirmed before a contract update can be added';
  end if;
  if v_archived_at is not null then
    raise exception using errcode = '23514', message = 'Archived work is read-only';
  end if;
  select count(*) into v_count from public.creator_work_execution_contract_updates
  where creator_work_id = new.creator_work_id;
  if v_count >= 50 then
    raise exception using errcode = '23514', message = 'Execution contract updates are limited to 50 files';
  end if;
  return new;
end;
$$;

drop trigger if exists creator_work_execution_contract_update_guard on public.creator_work_execution_contract_updates;
create trigger creator_work_execution_contract_update_guard
before insert or update or delete on public.creator_work_execution_contract_updates
for each row execute function public.guard_creator_work_execution_contract_update();

create or replace function public.save_creator_work_execution_followup(
  p_creator_work_id uuid,
  p_expected_revision integer,
  p_no_product boolean,
  p_execution_link text,
  p_execution_video_links jsonb,
  p_execution_date date,
  p_products jsonb,
  p_dispatch_address text,
  p_courier_name text,
  p_awb text,
  p_dispatch_date date,
  p_actor_id uuid
)
returns public.creator_work_execution_followups
language plpgsql
security definer
set search_path = ''
as $$
declare
  work_row public.creator_works%rowtype;
  execution_row public.creator_work_executions%rowtype;
  actor_row public.employee_users%rowtype;
  saved public.creator_work_execution_followups%rowtype;
  product_row jsonb;
  v_revision integer;
begin
  select * into actor_row from public.employee_users where id = p_actor_id and is_active;
  if not found then raise exception using errcode = '42501', message = 'Active employee required'; end if;
  select * into work_row from public.creator_works where id = p_creator_work_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator work not found'; end if;
  if work_row.archived_at is not null then raise exception using errcode = '23514', message = 'Archived work is read-only'; end if;
  if work_row.accepted_offer_id is null or work_row.founder_decision <> 'approved' then
    raise exception using errcode = '23514', message = 'Execution updates require an accepted, Founder-approved offer';
  end if;
  select * into execution_row from public.creator_work_executions
  where creator_work_id = p_creator_work_id for update;
  if not found or execution_row.state <> 'confirmed' then
    raise exception using errcode = '23514', message = 'Execution must be confirmed before later details can be saved';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception using errcode = '22023', message = 'Invalid Execution update revision';
  end if;
  if p_products is null or jsonb_typeof(p_products) <> 'array' or jsonb_array_length(p_products) > 50 then
    raise exception using errcode = '22023', message = 'Products must be a list of at most 50 rows';
  end if;
  if p_execution_video_links is null or jsonb_typeof(p_execution_video_links) <> 'array'
     or jsonb_array_length(p_execution_video_links) > 20 then
    raise exception using errcode = '22023', message = 'Execution video links must be a list of at most 20 links';
  end if;
  if coalesce(length(p_execution_link), 0) > 1000
     or (nullif(btrim(p_execution_link), '') is not null and p_execution_link !~* '^https?://') then
    raise exception using errcode = '22023', message = 'Execution link must be an HTTP or HTTPS URL';
  end if;
  if coalesce(length(p_dispatch_address), 0) > 1000 or coalesce(length(p_courier_name), 0) > 120 or coalesce(length(p_awb), 0) > 120 then
    raise exception using errcode = '22023', message = 'Execution detail field is too long';
  end if;
  if coalesce(p_no_product, false) and (
      jsonb_array_length(p_products) <> 0 or nullif(btrim(p_dispatch_address), '') is not null
      or nullif(btrim(p_courier_name), '') is not null or nullif(btrim(p_awb), '') is not null
      or p_dispatch_date is not null
  ) then
    raise exception using errcode = '23514', message = 'No-product work cannot contain dispatch details';
  end if;
  for product_row in select value from jsonb_array_elements(p_products)
  loop
    if jsonb_typeof(product_row) <> 'object' or nullif(btrim(product_row->>'name'), '') is null
       or length(product_row->>'name') > 200 then
      raise exception using errcode = '23514', message = 'Each product needs a name of 200 characters or fewer';
    end if;
    if coalesce(product_row->>'quantity', '') !~ '^[1-9][0-9]{0,6}$' then
      raise exception using errcode = '23514', message = 'Each product quantity must be between 1 and 1,000,000';
    end if;
    if (product_row->>'quantity')::integer > 1000000 then
      raise exception using errcode = '23514', message = 'Each product quantity must be between 1 and 1,000,000';
    end if;
  end loop;
  if exists (
    select 1 from jsonb_array_elements(p_execution_video_links) as item(value)
    where jsonb_typeof(item.value) <> 'string'
       or nullif(btrim(item.value #>> '{}'), '') is null
       or length(item.value #>> '{}') > 1000
       or (item.value #>> '{}') !~* '^https?://'
  ) then
    raise exception using errcode = '22023', message = 'Execution video links must be valid HTTP or HTTPS URLs';
  end if;
  select coalesce(max(revision), 0) into v_revision
  from public.creator_work_execution_followups where creator_work_id = p_creator_work_id;
  if v_revision <> p_expected_revision then
    raise exception using errcode = '40001', message = 'Execution details changed; reload before saving';
  end if;
  insert into public.creator_work_execution_followups (
    creator_work_id, revision, no_product, execution_link, execution_video_links, execution_date,
    products, dispatch_address, courier_name, awb, dispatch_date, updated_by
  ) values (
    p_creator_work_id, v_revision + 1, coalesce(p_no_product, false), nullif(btrim(p_execution_link), ''),
    p_execution_video_links, p_execution_date, p_products, nullif(btrim(p_dispatch_address), ''),
    nullif(btrim(p_courier_name), ''), nullif(btrim(p_awb), ''), p_dispatch_date, p_actor_id
  ) returning * into saved;
  return saved;
end;
$$;

create or replace function public.capture_creator_execution_followup_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.record_creator_work_update(new.creator_work_id, 'execution_details_update', new.id, new.updated_by);
  return new;
end;
$$;

drop trigger if exists creator_execution_followup_work_update on public.creator_work_execution_followups;
create trigger creator_execution_followup_work_update after insert on public.creator_work_execution_followups
for each row execute function public.capture_creator_execution_followup_update();

create or replace function public.capture_creator_execution_contract_followup_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.record_creator_work_update(new.creator_work_id, 'execution_contract_update', new.id, new.uploaded_by);
  return new;
end;
$$;

drop trigger if exists creator_execution_contract_followup_work_update on public.creator_work_execution_contract_updates;
create trigger creator_execution_contract_followup_work_update after insert on public.creator_work_execution_contract_updates
for each row execute function public.capture_creator_execution_contract_followup_update();

alter table public.creator_work_execution_followups enable row level security;
alter table public.creator_work_execution_contract_updates enable row level security;
revoke all on public.creator_work_execution_followups, public.creator_work_execution_contract_updates from public, anon, authenticated, service_role;
grant select on public.creator_work_execution_followups, public.creator_work_execution_contract_updates to service_role;
grant insert on public.creator_work_execution_contract_updates to service_role;
revoke all on function public.save_creator_work_execution_followup(uuid, integer, boolean, text, jsonb, date, jsonb, text, text, text, date, uuid) from public, anon, authenticated;
grant execute on function public.save_creator_work_execution_followup(uuid, integer, boolean, text, jsonb, date, jsonb, text, text, text, date, uuid) to service_role;
revoke all on function public.guard_creator_work_execution_followup() from public, anon, authenticated;
revoke all on function public.guard_creator_work_execution_contract_update() from public, anon, authenticated;
revoke all on function public.capture_creator_execution_followup_update() from public, anon, authenticated;
revoke all on function public.capture_creator_execution_contract_followup_update() from public, anon, authenticated;

commit;
