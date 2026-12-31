-- Allow a task submission to combine a short description, up to five proof
-- links, and one supported attachment. At least one proof item is still
-- required by the existing gla_task_write validation.
--
-- This narrowly patches the installed function in place so existing custom
-- assignment checks and function privileges remain intact.
begin;

do $migration$
declare
  v_definition text;
  v_guard text := $guard$    if (v_proof_text is not null and (jsonb_array_length(v_proof_links)>0 or v_attachment_path is not null)) or (jsonb_array_length(v_proof_links)>0 and v_attachment_path is not null) then raise exception using errcode='22023', message='Choose one proof format: text, links, or one file'; end if;$guard$;
  v_position integer;
begin
  if to_regprocedure('public.gla_task_write(uuid,text,jsonb)') is null then
    raise exception 'Required function public.gla_task_write(uuid,text,jsonb) is missing; apply the GlaTask write RPC first';
  end if;

  select pg_get_functiondef('public.gla_task_write(uuid,text,jsonb)'::regprocedure)
    into v_definition;

  v_position := strpos(v_definition, v_guard);
  if v_position = 0 then
    if position('Choose one proof format: text, links, or one file' in v_definition) = 0 then
      return;
    end if;
    raise exception 'Proof exclusivity error exists in an unexpected function layout; inspect the installed gla_task_write function before applying';
  end if;
  if strpos(substr(v_definition, v_position + length(v_guard)), v_guard) > 0 then
    raise exception 'Multiple proof exclusivity guards found; inspect the installed gla_task_write function before applying';
  end if;

  execute replace(v_definition, v_guard, '');
end;
$migration$;

commit;
