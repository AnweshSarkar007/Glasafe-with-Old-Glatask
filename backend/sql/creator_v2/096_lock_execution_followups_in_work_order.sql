-- Keep the append guards in the same work-then-execution lock order as the save RPC.
begin;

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
  select w.archived_at into v_archived_at
  from public.creator_works w where w.id = new.creator_work_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Creator work not found';
  end if;
  if v_archived_at is not null then
    raise exception using errcode = '23514', message = 'Archived work is read-only';
  end if;
  select e.state into v_state
  from public.creator_work_executions e where e.creator_work_id = new.creator_work_id for update;
  if not found or v_state <> 'confirmed' then
    raise exception using errcode = '23514', message = 'Execution must be confirmed before later details can be added';
  end if;
  return new;
end;
$$;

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
  select w.archived_at into v_archived_at
  from public.creator_works w where w.id = new.creator_work_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'Creator work not found';
  end if;
  if v_archived_at is not null then
    raise exception using errcode = '23514', message = 'Archived work is read-only';
  end if;
  select e.state into v_state
  from public.creator_work_executions e where e.creator_work_id = new.creator_work_id for update;
  if not found or v_state <> 'confirmed' then
    raise exception using errcode = '23514', message = 'Execution must be confirmed before a contract update can be added';
  end if;
  select count(*) into v_count from public.creator_work_execution_contract_updates
  where creator_work_id = new.creator_work_id;
  if v_count >= 50 then
    raise exception using errcode = '23514', message = 'Execution contract updates are limited to 50 files';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_creator_work_execution_followup() from public, anon, authenticated;
revoke all on function public.guard_creator_work_execution_contract_update() from public, anon, authenticated;

commit;
