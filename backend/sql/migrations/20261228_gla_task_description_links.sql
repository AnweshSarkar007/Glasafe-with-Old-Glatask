-- Add task descriptions and optional ordered supplementary links.
alter table public.gla_tasks
  add column if not exists task_description text,
  add column if not exists additional_links text[] not null default '{}';

alter table public.gla_tasks
  add constraint gla_tasks_task_description_length_check
  check (task_description is null or length(trim(task_description)) between 1 and 2000);

alter table public.gla_tasks
  add constraint gla_tasks_additional_links_check
  check (cardinality(additional_links) <= 10);
