-- Let imported historical work retain later Execution edits and accept new
-- Post-Work AD Rights through the normal Founder approval flow. The import
-- itself writes completed/approved facts directly and creates no requests.
begin;

create or replace function public.capture_creator_assignment_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  work_is_historical boolean;
  v_decision_id uuid;
  v_actor_id uuid;
begin
  select work.is_historical into work_is_historical
  from public.creator_works work
  where work.id = new.creator_work_id;

  -- The initial Anjali assignment is part of the import baseline. Later
  -- employee-driven reassignment of a historical work remains observable.
  if coalesce(work_is_historical, false) and new.assigned_by is null then
    return new;
  end if;

  perform public.record_creator_work_update(new.creator_work_id, 'assignment', new.id, new.assigned_by);

  if new.assigned_team_member_id is null then return new; end if;

  select decision.id, decision.actor_id into v_decision_id, v_actor_id
  from public.creator_works work
  join public.creator_approval_requests request
    on request.creator_work_id = work.id and request.request_kind = 'PRICE'
  join public.creator_approval_decisions decision
    on decision.creator_approval_request_id = request.id and decision.action = 'countered'
  where work.id = new.creator_work_id
    and work.founder_decision = 'approved'
    and work.founder_decision_type = 'founder_offer'
    and work.team_response_status = 'pending'
  order by decision.recorded_at desc, decision.id desc
  limit 1;

  if v_decision_id is not null then
    insert into public.creator_work_update_notifications
      (creator_work_id, decision_id, source_kind, source_id, recipient_id, assignment_interval_id, actor_id)
    values
      (new.creator_work_id, v_decision_id, 'founder_decision', v_decision_id,
       new.assigned_team_member_id, new.id, v_actor_id)
    on conflict (source_kind, source_id, recipient_id, assignment_interval_id)
      where source_id is not null do nothing;
  end if;

  return new;
end;
$$;

create or replace function public.capture_creator_execution_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  work_is_historical boolean;
begin
  if (tg_op = 'INSERT' and new.state = 'confirmed')
     or (tg_op = 'UPDATE' and old.state = 'draft' and new.state = 'confirmed') then
    if tg_op = 'INSERT' and new.created_by is null and new.confirmed_by is null then
      select work.is_historical into work_is_historical
      from public.creator_works work
      where work.id = new.creator_work_id;
      if coalesce(work_is_historical, false) then return new; end if;
    end if;
    perform public.record_creator_work_update(new.creator_work_id, 'execution_confirmed', new.creator_work_id, new.confirmed_by);
  end if;
  return new;
end;
$$;

create or replace function public.create_creator_rights_purchase(
  p_creator_work_id uuid,
  p_monthly_rate numeric,
  p_whole_months integer,
  p_execution_link text,
  p_actor_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved public.creator_rights_purchases%rowtype;
  work_row public.creator_works%rowtype;
  actor_row public.employee_users%rowtype;
  clean_execution_link text := nullif(btrim(p_execution_link), '');
begin
  select * into actor_row from public.employee_users where id = p_actor_id and is_active;
  if not found then raise exception using errcode = '42501', message = 'Active employee required'; end if;
  if p_monthly_rate is null or p_monthly_rate <= 0 or p_whole_months is null or p_whole_months < 1 then
    raise exception using errcode = '22023', message = 'Enter a positive monthly rate and whole-month duration';
  end if;
  if clean_execution_link is not null and clean_execution_link !~* '^https?://' then
    raise exception using errcode = '22023', message = 'Execution link must be a valid HTTP or HTTPS URL';
  end if;

  select * into work_row from public.creator_works where id = p_creator_work_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator work not found'; end if;

  if not (
    work_row.is_historical
    and work_row.work_status = 'payment_complete'
  ) and work_row.accepted_offer_id is null and not (
    work_row.founder_decision = 'approved' and work_row.team_response_status = 'accepted'
  ) then
    raise exception using errcode = '23514', message = 'A Founder-approved and accepted work is required before adding AD Rights';
  end if;

  insert into public.creator_rights_purchases (
    creator_work_id, purchase_kind, monthly_rate, whole_months, execution_link, created_by, status
  ) values (work_row.id, 'ADDITIONAL', p_monthly_rate, p_whole_months, clean_execution_link, p_actor_id, 'draft')
  returning * into saved;
  return to_jsonb(saved);
end;
$$;

revoke all on function public.capture_creator_assignment_update() from public, anon, authenticated;
grant execute on function public.capture_creator_assignment_update() to service_role;
revoke all on function public.capture_creator_execution_update() from public, anon, authenticated;
grant execute on function public.capture_creator_execution_update() to service_role;
revoke all on function public.create_creator_rights_purchase(uuid, numeric, integer, text, uuid) from public, anon, authenticated;
grant execute on function public.create_creator_rights_purchase(uuid, numeric, integer, text, uuid) to service_role;

commit;
