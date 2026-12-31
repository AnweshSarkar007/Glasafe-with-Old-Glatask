-- Execution contract files can be uploaded before product dispatch details are ready.
-- Drafts may stay partial; confirmation and per-product validation remain in place.
begin;

create or replace function public.save_creator_work_execution_draft(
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
returns public.creator_work_executions
language plpgsql
security definer
set search_path = ''
as $$
declare
  work_row public.creator_works%rowtype;
  actor_row public.employee_users%rowtype;
  saved public.creator_work_executions%rowtype;
  product_row jsonb;
begin
  select * into actor_row from public.employee_users where id = p_actor_id and is_active;
  if not found then raise exception using errcode = '42501', message = 'Active employee required'; end if;
  select * into work_row from public.creator_works where id = p_creator_work_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator work not found'; end if;
  if work_row.archived_at is not null then raise exception using errcode = '23514', message = 'Archived work is read-only'; end if;
  if work_row.accepted_offer_id is null or work_row.founder_decision <> 'approved'
     or work_row.work_status not in ('negotiation_complete', 'execution') then
    raise exception using errcode = '23514', message = 'Execution requires an accepted, Founder-approved offer';
  end if;
  if p_products is null or jsonb_typeof(p_products) <> 'array' or jsonb_array_length(p_products) > 50 then
    raise exception using errcode = '22023', message = 'Products must be an array with at most 50 rows';
  end if;
  if p_execution_video_links is null or jsonb_typeof(p_execution_video_links) <> 'array'
     or jsonb_array_length(p_execution_video_links) > 20
     or exists (
       select 1 from jsonb_array_elements(p_execution_video_links) as item(value)
       where jsonb_typeof(item.value) <> 'string' or nullif(btrim(item.value #>> '{}'), '') is null
     ) then
    raise exception using errcode = '22023', message = 'Execution video links must be a list of at most 20 non-empty links';
  end if;
  if coalesce(p_no_product, false)
     and (jsonb_array_length(p_products) <> 0 or nullif(btrim(p_dispatch_address), '') is not null
       or p_courier_name is not null or p_awb is not null or p_dispatch_date is not null) then
    raise exception using errcode = '23514', message = 'No-product work cannot contain dispatch details';
  end if;
  for product_row in select value from jsonb_array_elements(p_products)
  loop
    if nullif(btrim(product_row->>'name'), '') is null
       or coalesce((product_row->>'quantity')::numeric, 0) <= 0
       or (product_row->>'quantity')::numeric > 1000000
       or (product_row->>'quantity')::numeric <> trunc((product_row->>'quantity')::numeric)
       or coalesce((product_row->>'unit_price')::numeric, -1) < 0
       or (product_row->>'unit_price')::numeric > 9999999999.99
       or ((product_row->>'unit_price')::numeric * (product_row->>'quantity')::numeric) > 9999999999.99 then
      raise exception using errcode = '23514', message = 'Each product needs a name, positive quantity and non-negative unit price';
    end if;
  end loop;
  select * into saved from public.creator_work_executions where creator_work_id = p_creator_work_id for update;
  if found then
    if saved.state <> 'draft' or saved.revision <> p_expected_revision then
      raise exception using errcode = '40001', message = 'Execution changed; reload before saving';
    end if;
    update public.creator_work_executions set
      revision = revision + 1, no_product = coalesce(p_no_product, false),
      execution_link = nullif(btrim(p_execution_link), ''),
      execution_video_links = p_execution_video_links,
      execution_date = p_execution_date, products = p_products,
      dispatch_address = nullif(btrim(p_dispatch_address), ''),
      courier_name = nullif(btrim(p_courier_name), ''), awb = nullif(btrim(p_awb), ''),
      dispatch_date = p_dispatch_date, updated_by = p_actor_id, updated_at = now()
    where creator_work_id = p_creator_work_id returning * into saved;
  else
    if p_expected_revision <> 0 then raise exception using errcode = '40001', message = 'Execution draft changed; reload before saving'; end if;
    insert into public.creator_work_executions (
      creator_work_id, no_product, execution_link, execution_video_links, execution_date,
      products, dispatch_address, courier_name, awb, dispatch_date, revision, created_by, updated_by
    ) values (
      p_creator_work_id, coalesce(p_no_product, false), nullif(btrim(p_execution_link), ''),
      p_execution_video_links, p_execution_date, p_products, nullif(btrim(p_dispatch_address), ''),
      nullif(btrim(p_courier_name), ''), nullif(btrim(p_awb), ''), p_dispatch_date, 1, p_actor_id, p_actor_id
    ) returning * into saved;
  end if;
  return saved;
end;
$$;

revoke all on function public.save_creator_work_execution_draft(uuid, integer, boolean, text, jsonb, date, jsonb, text, text, text, date, uuid) from public, anon, authenticated;
grant execute on function public.save_creator_work_execution_draft(uuid, integer, boolean, text, jsonb, date, jsonb, text, text, text, date, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
