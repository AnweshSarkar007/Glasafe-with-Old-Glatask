begin;

-- If a Founder counter was made while the work was unassigned, create the
-- handler's unread decision receipt when the work receives an active assignee.
create or replace function public.capture_creator_assignment_update()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_decision_id uuid;
  v_actor_id uuid;
begin
  perform public.record_creator_work_update(new.creator_work_id, 'assignment', new.id, new.assigned_by);

  if new.assigned_team_member_id is null then return new; end if;

  select d.id, d.actor_id into v_decision_id, v_actor_id
  from public.creator_works w
  join public.creator_approval_requests r on r.creator_work_id = w.id and r.request_kind = 'PRICE'
  join public.creator_approval_decisions d on d.creator_approval_request_id = r.id and d.action = 'countered'
  where w.id = new.creator_work_id
    and w.founder_decision = 'approved'
    and w.founder_decision_type = 'founder_offer'
    and w.team_response_status = 'pending'
  order by d.recorded_at desc, d.id desc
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

revoke all on function public.capture_creator_assignment_update() from public, anon, authenticated;
grant execute on function public.capture_creator_assignment_update() to service_role;

commit;
