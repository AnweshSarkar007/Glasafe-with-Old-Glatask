-- Existing installations only. Keep old server timers harmless until redeployed.
begin;

do $retire$
declare
  reminder_job record;
begin
  if to_regclass('cron.job') is not null then
    for reminder_job in
      select jobid, command from cron.job
      where jobname = 'gla-task-due-reminders' and database = current_database()
    loop
      if lower(btrim(reminder_job.command, ' ;')) <> 'select public.gla_task_emit_due_reminders()' then
        raise exception 'Unexpected GlaTask Cron command for job %', reminder_job.jobid;
      end if;
      perform cron.unschedule(reminder_job.jobid);
    end loop;
  end if;

  if to_regclass('public.gla_task_reminder_sweep_slots') is not null then
    alter table public.gla_task_reminder_sweep_slots enable row level security;
    revoke all on table public.gla_task_reminder_sweep_slots from public, anon, authenticated;
  end if;
end;
$retire$;

-- Preserve the no-argument integer contract without scanning tasks or writing rows.
create or replace function public.gla_task_emit_due_reminders()
returns integer language sql security invoker set search_path = pg_catalog
as $$ select 0 $$;

revoke all on function public.gla_task_emit_due_reminders() from public, anon, authenticated;
grant execute on function public.gla_task_emit_due_reminders() to service_role;

commit;
