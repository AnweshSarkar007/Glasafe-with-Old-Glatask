-- Apply after workflow and display-name migrations. Roster supplied by server only.
begin;
-- Fail before replacement if PostgREST could resolve another overload.
do $preflight$
begin
  if exists (
    select 1 from pg_proc where pronamespace = 'public'::regnamespace
      and proname = 'gla_task_workload_page'
      and oid is distinct from to_regprocedure('public.gla_task_workload_page(uuid,jsonb,integer,jsonb)')
  ) then
    raise exception 'Review existing gla_task_workload_page overloads before installing this version';
  end if;
  -- PL/pgSQL normally resolves these columns only on the first request.
  perform t.id,t.task_name,t.assigned_to,t.task_giver_id,t.approver_id,t.category,t.status,
    t.version,t.created_at,t.submission_deadline,t.time_needed_minutes,t.original_time_needed_minutes
    from public.gla_tasks t limit 0;
  perform id,is_active,gla_task_role,gla_task_display_name,employee_name from public.employee_users limit 0;
  perform task_id,worker_id,started_at,ended_at from public.gla_task_time_sessions limit 0;
end;
$preflight$;

create or replace function public.gla_task_workload_page(
  p_user_id uuid, p_filters jsonb, p_page integer, p_roster jsonb
) returns jsonb
language plpgsql stable security invoker set search_path = pg_catalog, public
as $workload$
declare
  v_role text;
  v_now timestamptz := date_trunc('milliseconds', statement_timestamp());
  v_employee uuid;
  v_giver uuid;
  v_category text := nullif(p_filters->>'category','');
  v_status text := nullif(p_filters->>'status','');
  v_from date;
  v_to date;
  v_start timestamptz;
  v_end timestamptz;
  v_live boolean;
  v_size constant integer := 15;
begin
  select gla_task_role into v_role from public.employee_users
  where id = p_user_id and is_active and gla_task_role in ('ADMIN','MANAGER','EMPLOYEE');
  if not found then raise exception 'Invalid GlaTask viewer' using errcode = '42501'; end if;
  begin
    v_employee := nullif(p_filters->>'employee','')::uuid;
    v_giver := nullif(p_filters->>'giver','')::uuid;
  exception when invalid_text_representation then
    raise exception 'Invalid employee or task giver ID' using errcode = '22023';
  end;
  begin
    v_from := nullif(p_filters->>'dateFrom','')::date;
    v_to := nullif(p_filters->>'dateTo','')::date;
  exception when invalid_datetime_format or datetime_field_overflow or invalid_text_representation then
    raise exception 'Use valid calendar dates in YYYY-MM-DD format' using errcode = '22023';
  end;
  if v_from is not null and (not isfinite(v_from) or not isfinite(v_to)
      or to_char(v_from,'YYYY-MM-DD') <> p_filters->>'dateFrom'
      or to_char(v_to,'YYYY-MM-DD') <> p_filters->>'dateTo') then
    raise exception 'Use valid calendar dates in YYYY-MM-DD format' using errcode = '22023';
  end if;
  if (v_from is null) <> (v_to is null) or v_to - v_from not between 0 and 89 then
    raise exception 'Choose a valid date range of no more than 90 days' using errcode = '22023';
  end if;
  v_start := v_from::timestamp at time zone 'Asia/Kolkata';
  v_end := (v_to + 1)::timestamp at time zone 'Asia/Kolkata';
  v_live := v_start is null or (v_now >= v_start and v_now < v_end);
  return (
    with team as (
      select distinct employee_id, category
      from jsonb_to_recordset(p_roster->'teamPairs') as x(employee_id uuid, category text)
    ), scoped as (
      select t.id, t.task_name, t.assigned_to, t.task_giver_id, t.category, t.status,
        t.version, t.created_at, t.submission_deadline, t.time_needed_minutes, t.original_time_needed_minutes,
        coalesce(nullif(a.gla_task_display_name,''),nullif(a.employee_name,''),'Unknown') as assigned_to_name,
        coalesce(nullif(g.gla_task_display_name,''),nullif(g.employee_name,''),'Unknown') as task_giver_name,
        t.status not in ('completed','cancelled') as pending,
        coalesce(t.status not in ('completed','cancelled','waiting_approval') and t.submission_deadline < v_now,false) as overdue,
        v_role = 'ADMIN' or (v_role = 'MANAGER' and t.task_giver_id = p_user_id) as timer_visible,
        v_role = 'ADMIN' or p_user_id in (t.task_giver_id,t.assigned_to) or team.employee_id is not null as efficiency_visible,
        v_role = 'ADMIN' or p_user_id in (t.task_giver_id,t.assigned_to)
          or coalesce(t.approver_id = p_user_id,false) as can_open_details
      from public.gla_tasks t
      join public.employee_users a on a.id = t.assigned_to
      join public.employee_users g on g.id = t.task_giver_id
      left join team on team.employee_id = t.assigned_to and team.category = t.category
      where a.is_active and a.gla_task_role in ('ADMIN','MANAGER','EMPLOYEE')
        and (v_role = 'ADMIN' or (v_role = 'MANAGER' and t.task_giver_id = p_user_id)
          or ((p_roster->'visibleIds') ? t.assigned_to::text
              and (p_user_id in (t.assigned_to,t.task_giver_id) or team.employee_id is not null)))
        and (v_status is null or t.status = v_status)
        and (v_category is null or case when v_category = 'Founders Office'
          then (p_roster->'foundersIds') ? t.assigned_to::text else t.category = v_category end)
    ), periods as (
      select s.task_id, s.worker_id, s.ended_at is null as running,
        date_trunc('milliseconds',s.started_at) as started,
        date_trunc('milliseconds',coalesce(s.ended_at,v_now)) as ended
      from public.gla_task_time_sessions s join scoped t on t.id = s.task_id
      -- Use half-open IST bounds. Keep sessions crossing midnight.
      where v_start is null or (s.started_at < v_end and coalesce(s.ended_at,v_now) > v_start)
    ), clipped as (
      select *, greatest(started,v_start) as clipped_start,
        greatest(0,extract(epoch from least(ended,v_end) - greatest(started,v_start))) as seconds
      from periods
    ), workers as (
      select task_id, worker_id,
        sum(seconds) as seconds,
        coalesce(sum(seconds) filter (where not running or not v_live),0) as base,
        min(clipped_start) filter (where v_live and running and seconds > 0) as running_start,
        v_employee is null or worker_id = v_employee as selected
      from clipped group by task_id, worker_id
    ), effort as (
      select task_id, round(sum(seconds)) as range_seconds, sum(seconds) > 0 as overlaps_range,
        round(sum(seconds) filter (where selected)) as actual,
        round(sum(base) filter (where selected)) as base,
        min(running_start) filter (where selected) as running_start,
        bool_or(selected and seconds > 0) as worker_match
      from workers group by task_id
    ), eligible as (
      select t.*, coalesce(e.range_seconds,0) as range_seconds,
        case when t.timer_visible then coalesce(e.actual,0) end as actual_seconds,
        case when t.timer_visible then coalesce(e.base,0) end as timer_base_seconds,
        case when t.timer_visible then e.running_start end as timer_started_at,
        t.timer_visible and e.running_start is not null as timer_running
      from scoped t left join effort e on t.id = e.task_id
      where (v_start is null or t.pending or e.overlaps_range)
        and (v_employee is null or t.assigned_to = v_employee or e.worker_match)
    ), filtered as (
      select * from eligible where v_giver is null or task_giver_id = v_giver
    ), totals as (
      select count(*) as total, (count(*) + v_size - 1) / v_size as pages,
        count(*) filter (where pending) as pending_tasks,
        count(*) filter (where status = 'waiting_approval') as pending_approvals,
        count(*) filter (where overdue) as overdue,
        coalesce(sum(time_needed_minutes) filter (where pending),0) as estimated_minutes,
        coalesce(sum(actual_seconds),0) as recorded_seconds,
        count(*) filter (where timer_running) as running_tasks
      from filtered
    ), bounds as (
      select greatest(1,least(coalesce(p_page,1),pages)) as page from totals
    ), page_tasks as (
      select * from filtered order by pending desc, created_at desc, id desc
      limit v_size offset (select (page - 1) * v_size from bounds)
    ), running_preview as (
      select coalesce(assigned_to_name,'Unknown') || ': ' || coalesce(task_name,'Untitled') as label,
        pending,created_at,id
      from filtered where timer_running
      order by pending desc,created_at desc,id desc limit v_size
    ), lifetime as materialized (
      -- All-date reports already have whole-task seconds. For date ranges
      -- use the existing (task_id,worker_id,started_at) index for the subset
      -- needing efficiency on this page or delegated employee productivity.
      select f.id, f.original_time_needed_minutes, f.task_giver_id <> f.assigned_to as delegated,
        case when v_start is null then f.range_seconds else coalesce((
          select round(sum(greatest(0,extract(epoch from
            date_trunc('milliseconds',coalesce(s.ended_at,v_now)) - date_trunc('milliseconds',s.started_at)))))
          from public.gla_task_time_sessions s where s.task_id = f.id
        ),0) end as whole_seconds
      from filtered f
      where f.status = 'completed' and (f.id in (select id from page_tasks)
        or (v_employee is not null and f.task_giver_id <> f.assigned_to and f.original_time_needed_minutes > 0))
    ), breakdown as (
      select w.task_id, jsonb_agg(jsonb_build_object(
        'worker_id',w.worker_id,'worker_name',coalesce(nullif(u.gla_task_display_name,''),nullif(u.employee_name,''),'Unknown'),
        'worker_active',u.is_active is true,'actual_seconds',round(w.seconds),
        'timer_running',w.running_start is not null,'timer_started_at',w.running_start,
        'timer_base_seconds',round(w.base)) order by w.worker_id) as effort_by_worker
      from workers w join page_tasks p on p.id = w.task_id and p.timer_visible
      left join public.employee_users u on u.id = w.worker_id
      where w.selected and w.seconds > 0 group by w.task_id
    ), items as (
      select jsonb_agg((to_jsonb(p) - array['pending','created_at','original_time_needed_minutes','range_seconds','efficiency_visible'])
        || jsonb_build_object('effort_by_worker',coalesce(b.effort_by_worker,'[]'))
        || case when p.status = 'completed' and p.efficiency_visible then jsonb_build_object('efficiency_percent',
          case when p.original_time_needed_minutes > 0 and l.whole_seconds > 0
            then round(p.original_time_needed_minutes * 6000.0 / l.whole_seconds,1) end) else '{}' end
        || case when v_role = 'ADMIN' and p.status = 'completed' and l.whole_seconds = 0
          then '{"efficiency_review_required":true}'::jsonb else '{}' end
        order by p.pending desc,p.created_at desc,p.id desc) as page_rows
      from page_tasks p left join breakdown b on b.task_id = p.id
      left join lifetime l on l.id = p.id
    ), givers as (
      select distinct task_giver_id as id, task_giver_name as name from eligible
    )
    select jsonb_build_object('data',coalesce(items.page_rows,'[]'),'page',bounds.page,'pageSize',v_size,
      'total',totals.total,'totalPages',totals.pages,
      'summary',(to_jsonb(totals) - array['total','pages'])
        || jsonb_build_object('running_names',
          coalesce((select jsonb_agg(label order by pending desc,created_at desc,id desc) from running_preview),'[]')
          || case when totals.running_tasks > v_size
            then jsonb_build_array('+' || (totals.running_tasks - v_size) || ' more') else '[]'::jsonb end)
        || case when v_employee is null then '{}'::jsonb else jsonb_build_object('overall_productivity_percent',
          (select round(sum(original_time_needed_minutes)*6000.0 / nullif(sum(whole_seconds),0),1)
           from lifetime where delegated
             and original_time_needed_minutes > 0 and whole_seconds > 0)) end)
    || case when bounds.page = 1 or p_filters->>'includeOptions' = 'true' then
      jsonb_build_object('filter_options',jsonb_build_object(
        'employees',coalesce(p_roster->'employees','[]'),
        'categories',coalesce(p_roster->'categories','[]'),
        'givers',coalesce((select jsonb_agg(to_jsonb(g) order by g.name,g.id) from givers g),'[]')))
      else '{}'::jsonb end
    from totals cross join bounds cross join items
  );
end;
$workload$;
revoke all on function public.gla_task_workload_page(uuid,jsonb,integer,jsonb) from public, anon, authenticated;
grant execute on function public.gla_task_workload_page(uuid,jsonb,integer,jsonb) to service_role;
commit;
