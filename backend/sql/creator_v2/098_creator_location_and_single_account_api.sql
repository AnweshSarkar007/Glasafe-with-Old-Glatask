-- Compatibility phase for the Creator profile cleanup.
-- Apply before deploying the app change. Keep the legacy fields in place until
-- the new app is live; 099 removes them after that deployment gate.
begin;

alter table public.creator_profiles add column if not exists location text;

update public.creator_profiles
set location = city
where nullif(btrim(location), '') is null and nullif(btrim(city), '') is not null;

-- The app no longer lets the caller select an Instagram account for an
-- assignment. Keep the old signature temporarily for the deployed app and add
-- the no-account-selection signature used by the new app.
create or replace function public.assign_creator_to_work_native(
  p_creator_work_id uuid,
  p_creator_profile_id uuid,
  p_creator_team text,
  p_assigned_by uuid default null::uuid
)
returns jsonb
language sql
set search_path to ''
as $function$
  select public.assign_creator_to_work_native(
    p_creator_work_id,
    p_creator_profile_id,
    null::uuid,
    p_creator_team,
    p_assigned_by
  );
$function$;

revoke all on function public.assign_creator_to_work_native(uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.assign_creator_to_work_native(uuid, uuid, text, uuid)
  to service_role;

-- Preserve the legacy directory RPC contract while exposing only one Location
-- field and creator-only contact details.
create or replace function public.list_creator_profile_directory(
  p_query text default null,
  p_team text default null,
  p_category text default null,
  p_max_rate numeric default null,
  p_offset integer default 0,
  p_limit integer default 15,
  p_include_works boolean default false
)
returns jsonb
language sql
stable
set search_path to ''
as $function$
with matching as (
  select p.*
  from public.creator_profiles p
  where (
    nullif(btrim(p_query), '') is null
    or position(lower(btrim(p_query)) in lower(coalesce(p.name, ''))) > 0
    or position(lower(btrim(p_query)) in lower(coalesce(p.instagram_username, ''))) > 0
    or position(lower(btrim(p_query)) in lower(coalesce(p.instagram_profile_url, ''))) > 0
  )
    and (nullif(btrim(p_team), '') is null or p.creator_team = upper(btrim(p_team)))
    and (
      nullif(btrim(p_category), '') is null
      or exists (
        select 1 from unnest(coalesce(p.content_categories, array[]::text[])) as c(value)
        where lower(btrim(c.value)) = lower(btrim(p_category))
      )
    )
    and (
      p_max_rate is null
      or exists (
        select 1 from public.creator_works w
        where w.creator_profile_id = p.id
          and (
            case when btrim(coalesce(w.work_data->>'accepted_quotation_price', '')) ~ '^[0-9]+([.][0-9]+)?$'
              then btrim(w.work_data->>'accepted_quotation_price')::numeric end <= p_max_rate
            or case when btrim(coalesce(w.work_data->>'negotiated_rate', '')) ~ '^[0-9]+([.][0-9]+)?$'
              then btrim(w.work_data->>'negotiated_rate')::numeric end <= p_max_rate
          )
      )
    )
),
matching_count as (select count(*)::integer as total from matching),
page as (
  select matching.*, matching_count.total,
    (select count(*)::integer from public.creator_works w where w.creator_profile_id = matching.id) as work_count,
    (select e.employee_name from public.employee_users e where e.id = matching.assigned_team_member_id) as assigned_team_member_name
  from matching cross join matching_count
  order by lower(coalesce(matching.name, '')), matching.name, matching.id
  offset greatest(coalesce(p_offset, 0), 0)
  limit least(greatest(coalesce(p_limit, 15), 1), 50)
),
categories as (
  select min(btrim(c.value)) as category
  from public.creator_profiles p
  cross join lateral unnest(coalesce(p.content_categories, array[]::text[])) as c(value)
  where btrim(c.value) <> ''
  group by lower(btrim(c.value))
)
select jsonb_build_object(
  'data', coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', entry.id,
      'name', entry.name,
      'instagram_profile_url', entry.instagram_profile_url,
      'instagram_username', entry.instagram_username,
      'contact_number', entry.contact_number,
      'email', entry.email,
      'location', entry.location,
      'content_categories', entry.content_categories,
      'content_language', entry.content_language,
      'assigned_team_member_id', entry.assigned_team_member_id,
      'assigned_team_member_name', entry.assigned_team_member_name,
      'followers_count', entry.followers_count,
      'highest_reel_views', entry.highest_reel_views,
      'previously_worked', entry.previously_worked,
      'total_amount_spent', entry.total_amount_spent,
      'ads_running_currently', entry.ads_running_currently,
      'creator_team', entry.creator_team,
      'relationship_status', entry.relationship_status,
      'created_at', entry.created_at,
      'updated_at', entry.updated_at,
      'work_count', entry.work_count,
      'works', case when p_include_works then coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', w.id,
          'title', w.title,
          'work_status', w.work_status,
          'created_at', w.created_at,
          'founder_decision', w.founder_decision,
          'founder_decision_type', w.founder_decision_type,
          'founder_offer_price', w.founder_offer_price,
          'team_response_status', w.team_response_status,
          'team_counter_price', w.team_counter_price,
          'original_quote', coalesce(w.work_data->'quotation', w.work_data->'first_quote'),
          'negotiated_rate', coalesce(nullif(w.work_data->>'accepted_quotation_price', ''), nullif(w.work_data->>'negotiated_rate', '')),
          'execution_date', coalesce(nullif(w.work_data->>'execution_date', ''), nullif(w.work_data->>'execution_saved_at', '')),
          'payment_recorded', coalesce(w.work_data->>'payment_invoice_path', '') <> ''
        ) order by w.created_at desc, w.id desc)
        from public.creator_works w where w.creator_profile_id = entry.id
      ), '[]'::jsonb) else '[]'::jsonb end
    ) order by lower(coalesce(entry.name, '')), entry.name, entry.id)
    from page entry
  ), '[]'::jsonb),
  'categories', coalesce((select jsonb_agg(category order by lower(category), category) from categories), '[]'::jsonb),
  'total', (select total from matching_count),
  'hasMore', coalesce((
    select greatest(coalesce(p_offset, 0), 0) + count(*) < max(total) from page
  ), false)
);
$function$;

commit;
