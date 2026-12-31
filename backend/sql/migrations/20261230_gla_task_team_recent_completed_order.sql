-- Apply after 20261229_gla_task_team_page.sql. This migration changes ordering only.
begin;

create or replace function public.gla_task_team_page(
  p_user_id uuid, p_filters jsonb, p_page integer, p_roster jsonb
) returns jsonb
language plpgsql stable security invoker set search_path = pg_catalog, public
as $team_page$
declare
  v_role text;
  v_page integer := greatest(1, coalesce(p_page, 1));
  v_size constant integer := 15;
begin
  select gla_task_role into v_role from public.employee_users
  where id = p_user_id and is_active and gla_task_role in ('ADMIN','MANAGER','EMPLOYEE');
  if not found then raise exception 'Invalid GlaTask viewer' using errcode = '42501'; end if;
  return (
    with visible_assignments as (
      select distinct employee_id, category
      from jsonb_to_recordset(coalesce(p_roster->'teamPairs','[]'::jsonb)) as x(employee_id uuid, category text)
    ), matched as materialized (
      select t.*, a.employee_name as assignee_name, a.gla_task_display_name as assignee_display,
        g.employee_name as giver_name, g.gla_task_display_name as giver_display,
        coalesce(t.status not in ('waiting_approval','completed','cancelled') and t.submission_deadline < statement_timestamp(),false) as overdue,
        v_role = 'ADMIN' or p_user_id in (t.task_giver_id,t.assigned_to) or t.approver_id = p_user_id as can_open_details
      from public.gla_tasks t
      cross join (select gla_task_role from public.employee_users where id = p_user_id) viewer
      join public.employee_users a on a.id = t.assigned_to
      join public.employee_users g on g.id = t.task_giver_id
      left join visible_assignments va on va.employee_id = t.assigned_to and va.category = t.category
      where (v_role = 'ADMIN' or t.task_giver_id = p_user_id or va.employee_id is not null)
        and (nullif(p_filters->>'category','') is null or t.category = p_filters->>'category')
        and (nullif(p_filters->>'person','') is null or t.assigned_to = nullif(p_filters->>'person','')::uuid)
        and (nullif(p_filters->>'giver','') is null or t.task_giver_id = nullif(p_filters->>'giver','')::uuid)
        and (nullif(p_filters->>'status','') is null or t.status = p_filters->>'status')
        and (nullif(p_filters->>'deadlineFrom','') is null or t.submission_deadline >= (p_filters->>'deadlineFrom')::timestamptz)
        and (nullif(p_filters->>'deadlineTo','') is null or t.submission_deadline <= (p_filters->>'deadlineTo')::timestamptz)
        and (p_filters->'assignees' is null or t.assigned_to in
          (select value::uuid from jsonb_array_elements_text(p_filters->'assignees')))
    ), total_rows as (
      select count(*) as total from matched
    ), bounds as (
      select total, (total + v_size - 1) / v_size as pages,
        greatest(1, least(v_page, (total + v_size - 1) / v_size)) as page
      from total_rows
    ), page_rows as (
      select m.*, first_submission.submitted_at as first_submitted_at,
        first_submission.deadline_at_submission as first_deadline
      from matched m
      left join lateral (
        select s.submitted_at, s.deadline_at_submission
        from public.gla_task_submissions s where s.task_id = m.id order by s.version asc limit 1
      ) first_submission on true
      order by m.overdue desc, (m.status = 'completed') desc,
        case when m.status = 'completed' then coalesce(m.completed_at, m.submitted_at) end desc nulls last,
        m.submission_deadline asc nulls last, coalesce(m.time_needed_minutes,0) desc, m.id
      limit v_size offset (select (page - 1) * v_size from bounds)
    ), payload as (
      select jsonb_agg(
        jsonb_build_object(
          'id', id, 'created_at', created_at, 'assigned_to', assigned_to,
          'task_giver_id', task_giver_id, 'approver_id', approver_id,
          'category', category, 'task_name', task_name, 'status', status,
          'submission_deadline', submission_deadline, 'original_deadline_at', original_deadline_at,
          'time_needed_minutes', time_needed_minutes,
          'assigned_to_name', coalesce(nullif(assignee_display,''),nullif(assignee_name,''),'Unknown'),
          'task_giver_name', coalesce(nullif(giver_display,''),nullif(giver_name,''),'Unknown'),
          'can_open_details', can_open_details, 'task_link_private', not can_open_details,
          'submission_on_time', case when first_submitted_at is not null and coalesce(first_deadline,original_deadline_at,submission_deadline) is not null
            then first_submitted_at <= coalesce(first_deadline,original_deadline_at,submission_deadline) end
        ) || case when can_open_details then jsonb_build_object('task_link',task_link,'task_description',task_description,'additional_links',coalesce(to_jsonb(additional_links),'[]'::jsonb)) else '{}'::jsonb end
        order by page_rows.overdue desc, (page_rows.status = 'completed') desc,
          case when page_rows.status = 'completed' then coalesce(page_rows.completed_at, page_rows.submitted_at) end desc nulls last,
          page_rows.submission_deadline asc nulls last, coalesce(page_rows.time_needed_minutes,0) desc, page_rows.id
      ) as data from page_rows
    )
    select jsonb_build_object('data',coalesce(payload.data,'[]'::jsonb),'total',bounds.total,
      'page',bounds.page,'pageSize',v_size,'totalPages',bounds.pages)
    from bounds cross join payload
  );
end;
$team_page$;
revoke all on function public.gla_task_team_page(uuid,jsonb,integer,jsonb) from public, anon, authenticated;
grant execute on function public.gla_task_team_page(uuid,jsonb,integer,jsonb) to service_role;
commit;
