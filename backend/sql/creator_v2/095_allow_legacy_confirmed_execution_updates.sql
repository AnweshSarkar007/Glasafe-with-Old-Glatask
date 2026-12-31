-- Existing confirmed execution details remain editable for legacy work whose offer metadata was never imported.
-- Creator Edit authorization, active actor, confirmed Execution and non-archived work remain required.
begin;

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

commit;
