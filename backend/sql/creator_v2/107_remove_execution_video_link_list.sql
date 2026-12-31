-- Remove the duplicate multi-link field. Execution keeps its single execution_link.
begin;

do $$
declare
  function_row record;
  function_definition text;
  function_arg_types text;
  replacement_arg_types text;
  block_start integer;
  block_end integer;
  replaced_functions integer := 0;
begin
  for function_row in
    select p.oid, p.proname, pg_catalog.oidvectortypes(p.proargtypes) as arg_types
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('save_creator_work_execution_draft', 'save_creator_work_execution_followup')
      and p.prokind = 'f'
      and pg_catalog.pg_get_function_arguments(p.oid) like '%p_execution_video_links%'
  loop
    function_definition := pg_catalog.pg_get_functiondef(function_row.oid);
    function_arg_types := function_row.arg_types;
    replacement_arg_types := replace(function_arg_types, ', jsonb, date', ', date');

    function_definition := replace(function_definition, ', p_execution_video_links jsonb', '');
    function_definition := replace(function_definition, E'      execution_video_links = p_execution_video_links,\n', '');
    function_definition := replace(function_definition, 'execution_link, execution_video_links, execution_date', 'execution_link, execution_date');
    function_definition := replace(function_definition, 'p_execution_video_links, p_execution_date', 'p_execution_date');

    block_start := strpos(function_definition, '  if p_execution_video_links is null');
    if block_start > 0 then
      block_end := strpos(substr(function_definition, block_start), '  end if;');
      if block_end = 0 then raise exception 'Could not remove execution video-link validation from %', function_row.proname; end if;
      function_definition := substr(function_definition, 1, block_start - 1)
        || substr(function_definition, block_start + block_end + length('  end if;') - 1);
    end if;

    block_start := strpos(function_definition, '  if exists (' || E'\n    select 1 from jsonb_array_elements(p_execution_video_links)');
    if block_start > 0 then
      block_end := strpos(substr(function_definition, block_start), '  end if;');
      if block_end = 0 then raise exception 'Could not remove execution video-link URL validation from %', function_row.proname; end if;
      function_definition := substr(function_definition, 1, block_start - 1)
        || substr(function_definition, block_start + block_end + length('  end if;') - 1);
    end if;

    if position('execution_video_links' in function_definition) > 0
       or position('p_execution_video_links' in function_definition) > 0 then
      raise exception 'Execution video-link references remain in % after cleanup', function_row.proname;
    end if;

    execute function_definition;
    execute format('revoke all on function public.%I(%s) from public, anon, authenticated', function_row.proname, replacement_arg_types);
    execute format('grant execute on function public.%I(%s) to service_role', function_row.proname,
      replacement_arg_types);
    execute format('drop function public.%I(%s)', function_row.proname, function_arg_types);
    replaced_functions := replaced_functions + 1;
  end loop;
  if replaced_functions <> 2 then
    raise exception 'Expected to replace both Execution save RPCs, replaced %', replaced_functions;
  end if;
end;
$$;

do $$
declare
  function_definition text;
begin
  select pg_catalog.pg_get_functiondef(p.oid) into function_definition
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'confirm_creator_work_execution' and p.prokind = 'f'
  order by p.oid desc limit 1;
  if function_definition is null then
    raise exception 'confirm_creator_work_execution was not found';
  end if;
  function_definition := replace(function_definition, E'      ''execution_video_links'', execution_video_links,\n', '');
  if position('execution_video_links' in function_definition) > 0 then
    raise exception 'Execution confirmation still references execution_video_links';
  end if;
  execute function_definition;
end;
$$;

alter table public.creator_work_executions drop column if exists execution_video_links;
alter table public.creator_work_execution_followups drop column if exists execution_video_links;

notify pgrst, 'reload schema';
commit;
