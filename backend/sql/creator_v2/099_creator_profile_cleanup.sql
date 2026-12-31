-- Destructive half of the Creator profile cleanup.
-- Apply only after migration 098 and after the updated app is deployed.
begin;

do $preflight$
begin
  with ranked_current as (
    select a.id,
      row_number() over (
        partition by a.creator_profile_id
        order by a.is_primary desc,
          (public.creator_normalized_instagram_handle(a.instagram_username)
            = public.creator_normalized_instagram_handle(p.instagram_username)) desc,
          a.updated_at desc, a.created_at desc, a.id
      ) as position
    from public.creator_accounts a
    join public.creator_profiles p on p.id = a.creator_profile_id
    where a.released_at is null
  )
  update public.creator_accounts a
  set released_at = now(), updated_at = now()
  from ranked_current ranked
  where ranked.id = a.id and ranked.position > 1;

  if exists (
    select 1 from public.creator_accounts
    where released_at is null
    group by creator_profile_id
    having count(*) > 1
  ) then
    raise exception 'Creator cleanup stopped: a profile has more than one current Instagram account';
  end if;
end;
$preflight$;

create unique index if not exists creator_accounts_one_current_profile_uidx
  on public.creator_accounts (creator_profile_id)
  where released_at is null;

-- Remove manager and duplicate audience-location fields from retained legacy
-- snapshots while preserving the former creator city as Location.
update public.creator_legacy_source_history
set source_row = jsonb_set(
  source_row - 'manager_contact_number' - 'manager_email' - 'audience_location' - 'city',
  '{location}',
  coalesce(source_row->'city', source_row->'location', 'null'::jsonb),
  true
)
where source_row ? 'manager_contact_number' or source_row ? 'manager_email'
   or source_row ? 'audience_location' or source_row ? 'city';

-- Archived profile rows are otherwise immutable. This one-time, explicit
-- privacy cleanup only changes their retained legacy JSON snapshot.
alter table public.creator_profiles disable trigger creator_profiles_archive_guard;
update public.creator_profiles
set legacy_profile_data = jsonb_set(
  legacy_profile_data - 'manager_contact_number' - 'manager_email' - 'audience_location' - 'city',
  '{location}',
  coalesce(legacy_profile_data->'city', legacy_profile_data->'location', 'null'::jsonb),
  true
)
where legacy_profile_data ? 'manager_contact_number' or legacy_profile_data ? 'manager_email'
   or legacy_profile_data ? 'audience_location' or legacy_profile_data ? 'city';
alter table public.creator_profiles enable trigger creator_profiles_archive_guard;

-- Avoid emitting an audit event that would copy the removed values back into
-- immutable work snapshots. The other disabled guards are restored in the same
-- transaction immediately after this targeted JSON cleanup.
alter table public.creator_works disable trigger creator_works_archive_guard;
alter table public.creator_works disable trigger creator_works_record_change;
alter table public.creator_works disable trigger creator_work_refresh_profile_relationship;
update public.creator_works
set work_data = jsonb_set(
  work_data - 'manager_contact_number' - 'manager_email' - 'audience_location' - 'city',
  '{location}',
  coalesce(work_data->'city', work_data->'location', 'null'::jsonb),
  true
)
where work_data ? 'manager_contact_number' or work_data ? 'manager_email'
   or work_data ? 'audience_location' or work_data ? 'city';
alter table public.creator_works enable trigger creator_work_refresh_profile_relationship;
alter table public.creator_works enable trigger creator_works_record_change;
alter table public.creator_works enable trigger creator_works_archive_guard;

-- Merge audit stores account rows as JSON. Remove the retired primary flag
-- there too while retaining the historical handle and work identity.
update public.creator_profile_merge_audit audit
set source_accounts = (
  select coalesce(jsonb_agg(account_row.value - 'is_primary'), '[]'::jsonb)
  from jsonb_array_elements(case
    when jsonb_typeof(audit.source_accounts) = 'array' then audit.source_accounts
    else '[]'::jsonb
  end) as account_row(value)
)
where jsonb_typeof(audit.source_accounts) = 'array'
  and exists (
    select 1
    from jsonb_array_elements(case
      when jsonb_typeof(audit.source_accounts) = 'array' then audit.source_accounts
      else '[]'::jsonb
    end) as account_row(value)
    where account_row.value ? 'is_primary'
  );

update public.creator_profile_merge_audit
set conflicting_profile_values = (coalesce(conflicting_profile_values, '{}'::jsonb) - 'city')
  || case when coalesce(conflicting_profile_values, '{}'::jsonb) ? 'city'
    then jsonb_build_object('location', conflicting_profile_values->'city') else '{}'::jsonb end
where coalesce(conflicting_profile_values, '{}'::jsonb) ? 'city';

-- This reconciliation view is retained for historical payment parity checks.
-- Make its source projection explicit so it no longer depends on profile-only
-- columns from the legacy table.
create or replace view public.creator_legacy_payment_reconciliation as
with current_source as (
  select i.id,
    (nullif(btrim(i.payment_invoice_path), '') is not null
      or nullif(btrim(i.payment_contract_path), '') is not null
      or i.payment_contract_date is not null or i.payment_terms is not null
      or i.payment_unpaid_date is not null or i.payment_done_at is not null
      or i.execution_product_cost is not null or i.execution_delivery_cost is not null
      or i.execution_total_cost is not null or i.execution_advance is not null
      or i.execution_remaining is not null) as history_required,
    i.payment_invoice_path, i.payment_contract_path, i.payment_contract_date,
    i.payment_terms, i.payment_unpaid_date, i.payment_done_at,
    i.execution_product_cost, i.execution_delivery_cost, i.execution_total_cost,
    i.execution_advance, i.execution_remaining, i.video_total, i.ad_rights_total,
    i.quotation, i.negotiated_rate, i.accepted_quotation_price, i.created_at
  from public.influencers i
), latest_history as (
  select distinct on (source_influencer_id) *
  from public.creator_legacy_payment_history
  order by source_influencer_id, source_version desc
)
select i.id as source_influencer_id,
  i.history_required,
  h.source_version as target_version,
  h.source_version is not null as target_history_exists,
  case when not i.history_required and h.source_version is null then true
    when h.source_version is null then false else h.source_snapshot =
    pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
      'source_influencer_id', i.id,
      'payment_invoice_path', nullif(btrim(i.payment_invoice_path), ''),
      'payment_contract_path', nullif(btrim(i.payment_contract_path), ''),
      'payment_contract_date', i.payment_contract_date,
      'payment_terms', i.payment_terms,
      'payment_unpaid_date', i.payment_unpaid_date,
      'payment_done_at', i.payment_done_at,
      'execution_product_cost', i.execution_product_cost,
      'execution_delivery_cost', i.execution_delivery_cost,
      'execution_total_cost', i.execution_total_cost,
      'execution_advance', i.execution_advance,
      'execution_remaining', i.execution_remaining,
      'video_total', i.video_total,
      'ad_rights_total', i.ad_rights_total,
      'quotation', i.quotation,
      'negotiated_rate', i.negotiated_rate,
      'accepted_quotation_price', i.accepted_quotation_price,
      'created_at', i.created_at
    )) end as current_payment_payload_matches_target,
  lineage.resolution_status as history_lineage_status,
  lineage.target_version as lineage_target_version,
  case when lineage.resolution_status <> 'mapped' then false
    else lineage.target_version = h.source_version end as lineage_points_to_latest_history
from current_source i
left join latest_history h on h.source_influencer_id = i.id
left join public.creator_legacy_data_lineage lineage
  on lineage.source_table = 'influencers'
  and lineage.source_id = i.id
  and lineage.target_table = 'creator_legacy_payment_history'
  and lineage.relation_kind = 'legacy_payment_facts';

-- Keep exactly one current account for each profile. Released rows remain as
-- historical work identity links; the UI and assignment API expose one handle.
create or replace function public.sync_creator_current_account()
returns trigger
language plpgsql
set search_path to ''
as $function$
declare
  current_account public.creator_accounts%rowtype;
  account_followers bigint;
begin
  if new.archived_at is not null or new.merged_into_creator_profile_id is not null then
    return new;
  end if;

  if tg_op = 'UPDATE'
     and public.creator_normalized_instagram_handle(old.instagram_username)
       is distinct from public.creator_normalized_instagram_handle(new.instagram_username) then
    update public.creator_accounts
    set released_at = coalesce(released_at, now()), updated_at = now()
    where creator_profile_id = new.id and released_at is null;
  end if;

  select * into current_account
  from public.creator_accounts
  where creator_profile_id = new.id and released_at is null
  for update;

  if current_account.id is not null
     and public.creator_normalized_instagram_handle(current_account.instagram_username)
       is distinct from public.creator_normalized_instagram_handle(new.instagram_username) then
    update public.creator_accounts
    set released_at = coalesce(released_at, now()), updated_at = now()
    where id = current_account.id;
    current_account.id := null;
  end if;

  if tg_op = 'INSERT' or old.followers_count is distinct from new.followers_count then
    account_followers := new.followers_count;
  elsif current_account.id is not null then
    account_followers := coalesce(current_account.followers_count, new.followers_count);
  else
    account_followers := new.followers_count;
  end if;

  if current_account.id is null then
    insert into public.creator_accounts (
      creator_profile_id, instagram_username, instagram_profile_url, followers_count, released_at
    ) values (
      new.id, new.instagram_username, new.instagram_profile_url, account_followers, null
    );
  else
    update public.creator_accounts
    set instagram_username = new.instagram_username,
        instagram_profile_url = new.instagram_profile_url,
        followers_count = account_followers,
        updated_at = now()
    where id = current_account.id;
  end if;

  return new;
end;
$function$;

drop trigger if exists creator_profiles_primary_account_sync on public.creator_profiles;
create trigger creator_profiles_current_account_sync
after insert or update of instagram_username, instagram_profile_url, followers_count, archived_at, merged_into_creator_profile_id
on public.creator_profiles
for each row execute function public.sync_creator_current_account();
drop function if exists public.sync_creator_primary_account();

create or replace function public.create_creator_work_native(
  p_creator_profile_id uuid,
  p_title text,
  p_brief text default null::text,
  p_created_by uuid default null::uuid
)
returns jsonb
language plpgsql
set search_path to ''
as $function$
declare
  profile_row public.creator_profiles%rowtype;
  account_row public.creator_accounts%rowtype;
  saved_work public.creator_works%rowtype;
  reserved_work_number integer;
  assigned_at timestamptz := now();
  team text;
  profile_snapshot jsonb;
begin
  select * into profile_row from public.creator_profiles where id = p_creator_profile_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator not found'; end if;
  if profile_row.merged_into_creator_profile_id is not null then raise exception using errcode = '23514', message = 'Choose the canonical creator profile'; end if;
  if p_title is null or length(btrim(p_title)) = 0 or length(btrim(p_title)) > 160 then raise exception using errcode = '23514', message = 'Invalid work title'; end if;
  if p_brief is not null and length(btrim(p_brief)) > 4000 then raise exception using errcode = '23514', message = 'Work brief is too long'; end if;
  select * into account_row from public.creator_accounts
  where creator_profile_id = profile_row.id and released_at is null for share;
  if not found then raise exception using errcode = '23514', message = 'Creator has no current Instagram account'; end if;
  team := case when profile_row.creator_team = 'MARKETING' then 'PERFORMANCE' else 'SOCIAL' end;
  update public.creator_profiles set last_work_number = last_work_number + 1 where id = profile_row.id returning last_work_number into reserved_work_number;
  profile_snapshot := pg_catalog.to_jsonb(profile_row) || pg_catalog.jsonb_build_object(
    'instagram_username', account_row.instagram_username,
    'instagram_profile_url', account_row.instagram_profile_url,
    'followers_count', coalesce(account_row.followers_count, profile_row.followers_count),
    'creator_team', case when team = 'PERFORMANCE' then 'MARKETING' else 'SOCIAL' end
  );
  insert into public.creator_works (
    creator_profile_id, creator_account_id, creator_team, creator_assigned_at, creator_assigned_by,
    work_number, title, work_brief, work_status, created_by, work_data, assigned_team_member_id
  ) values (
    profile_row.id, account_row.id, team, assigned_at, p_created_by, reserved_work_number,
    btrim(p_title), nullif(btrim(p_brief), ''), 'not_started', p_created_by,
    profile_snapshot, profile_row.assigned_team_member_id
  ) returning * into saved_work;
  insert into public.creator_work_assignment_history (creator_work_id, assigned_team_member_id, assigned_by, assigned_at)
  values (saved_work.id, saved_work.assigned_team_member_id, p_created_by, saved_work.created_at);
  update public.creator_profiles set relationship_status = 'currently_working', updated_at = assigned_at where id = profile_row.id;
  return pg_catalog.to_jsonb(saved_work);
end;
$function$;

drop function if exists public.assign_creator_to_work(uuid, uuid, uuid, text, uuid);
drop function if exists public.assign_creator_to_work_native(uuid, uuid, uuid, text, uuid);

create or replace function public.assign_creator_to_work_native(
  p_creator_work_id uuid,
  p_creator_profile_id uuid,
  p_creator_team text,
  p_assigned_by uuid default null::uuid
)
returns jsonb
language plpgsql
set search_path to ''
as $function$
declare
  work_row public.creator_works%rowtype;
  profile_row public.creator_profiles%rowtype;
  account_row public.creator_accounts%rowtype;
  reserved_work_number integer;
  assigned_at timestamptz := now();
  profile_snapshot jsonb;
begin
  if p_creator_team is null or p_creator_team not in ('SOCIAL', 'PERFORMANCE') then
    raise exception using errcode = '23514', message = 'Choose Social or Performance for this work';
  end if;
  select * into work_row from public.creator_works where id = p_creator_work_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Creator work not found'; end if;
  if work_row.creator_profile_id is not null or work_row.legacy_influencer_id is not null then
    raise exception using errcode = '23514', message = 'A creator is already assigned to this work. Create a new work to select another creator.';
  end if;
  select * into profile_row from public.creator_profiles
  where id = p_creator_profile_id and merged_into_creator_profile_id is null for update;
  if not found then raise exception using errcode = 'P0002', message = 'Active creator profile not found'; end if;
  select * into account_row from public.creator_accounts
  where creator_profile_id = p_creator_profile_id and released_at is null for share;
  if not found then raise exception using errcode = '23514', message = 'Creator has no current Instagram account'; end if;
  update public.creator_profiles set last_work_number = last_work_number + 1
  where id = profile_row.id returning last_work_number into reserved_work_number;
  profile_snapshot := pg_catalog.to_jsonb(profile_row) || pg_catalog.jsonb_build_object(
    'instagram_username', account_row.instagram_username,
    'instagram_profile_url', account_row.instagram_profile_url,
    'followers_count', coalesce(account_row.followers_count, profile_row.followers_count),
    'creator_team', case when p_creator_team = 'PERFORMANCE' then 'MARKETING' else 'SOCIAL' end
  );
  update public.creator_works set creator_profile_id = profile_row.id, creator_account_id = account_row.id,
    creator_team = p_creator_team, creator_assigned_at = assigned_at, creator_assigned_by = p_assigned_by,
    work_number = reserved_work_number, work_data = profile_snapshot,
    assigned_team_member_id = profile_row.assigned_team_member_id, updated_at = assigned_at
  where id = work_row.id returning * into work_row;
  update public.creator_profiles set relationship_status = 'currently_working', updated_at = assigned_at where id = profile_row.id;
  return pg_catalog.to_jsonb(work_row);
end;
$function$;

create or replace function public.assign_creator_to_work(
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
    p_creator_work_id, p_creator_profile_id, p_creator_team, p_assigned_by
  );
$function$;

revoke all on function public.assign_creator_to_work_native(uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.assign_creator_to_work_native(uuid, uuid, text, uuid)
  to service_role;
revoke all on function public.assign_creator_to_work(uuid, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.assign_creator_to_work(uuid, uuid, text, uuid)
  to service_role;

create or replace function public.merge_creator_profiles(
  p_source_creator_profile_id uuid,
  p_target_creator_profile_id uuid,
  p_merged_by uuid default null::uuid
)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  source_profile public.creator_profiles%rowtype;
  target_profile public.creator_profiles%rowtype;
  account_row record;
  survivor_account_id uuid;
  same_handle text;
  transferred_accounts integer := 0;
  remapped_accounts integer := 0;
  target_has_current boolean;
begin
  if p_source_creator_profile_id is null or p_target_creator_profile_id is null
     or p_source_creator_profile_id = p_target_creator_profile_id then
    raise exception 'Choose two different creator profiles' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    least(p_source_creator_profile_id::text,p_target_creator_profile_id::text)||':'||
    greatest(p_source_creator_profile_id::text,p_target_creator_profile_id::text),0));
  select * into source_profile from public.creator_profiles where id=p_source_creator_profile_id for update;
  if not found or source_profile.merged_into_creator_profile_id is not null then
    raise exception 'Active source creator profile not found' using errcode='23514';
  end if;
  select * into target_profile from public.creator_profiles where id=p_target_creator_profile_id for update;
  if not found or target_profile.merged_into_creator_profile_id is not null then
    raise exception 'Active target creator profile not found' using errcode='23514';
  end if;
  if public.creator_normalized_instagram_handle(source_profile.instagram_username) is null
     or public.creator_normalized_instagram_handle(source_profile.instagram_username)
       is distinct from public.creator_normalized_instagram_handle(target_profile.instagram_username) then
    raise exception 'Instagram usernames must match to merge creators' using errcode='23514';
  end if;
  if exists(select 1 from public.creator_profiles where merged_into_creator_profile_id=p_source_creator_profile_id) then
    raise exception 'Merge the canonical source identity first' using errcode='23514';
  end if;
  if exists (
    select 1 from public.creator_works w
    join public.creator_accounts a on a.id = w.creator_account_id
    where a.creator_profile_id = p_source_creator_profile_id
      and w.creator_profile_id is distinct from p_source_creator_profile_id
  ) then
    raise exception 'A source Instagram account is assigned to a work owned by another profile; reconcile that work first' using errcode='23514';
  end if;
  insert into public.creator_profile_merge_audit (
    source_creator_profile_id,target_creator_profile_id,actor_id,transaction_id,
    source_profile,target_profile,source_accounts,conflicting_profile_values
  ) values (
    p_source_creator_profile_id,p_target_creator_profile_id,p_merged_by,txid_current(),
    to_jsonb(source_profile),to_jsonb(target_profile),
    coalesce((select jsonb_agg(to_jsonb(a)) from public.creator_accounts a where a.creator_profile_id=p_source_creator_profile_id),'[]'::jsonb),
    jsonb_build_object(
      'name',case when source_profile.name is distinct from target_profile.name then to_jsonb(source_profile.name) end,
      'contact_number',case when source_profile.contact_number is distinct from target_profile.contact_number then to_jsonb(source_profile.contact_number) end,
      'email',case when source_profile.email is distinct from target_profile.email then to_jsonb(source_profile.email) end,
      'location',case when source_profile.location is distinct from target_profile.location then to_jsonb(source_profile.location) end)
  );

  select exists(select 1 from public.creator_accounts
    where creator_profile_id=p_target_creator_profile_id and released_at is null) into target_has_current;
  for account_row in select * from public.creator_accounts where creator_profile_id=p_source_creator_profile_id for update loop
    same_handle := public.creator_normalized_instagram_handle(account_row.instagram_username);
    select id into survivor_account_id from public.creator_accounts
      where creator_profile_id=p_target_creator_profile_id
        and public.creator_normalized_instagram_handle(instagram_username)=same_handle
      order by (released_at is null) desc, created_at, id limit 1;
    if survivor_account_id is not null then
      update public.creator_works set creator_profile_id=p_target_creator_profile_id,
        creator_account_id=survivor_account_id where creator_account_id=account_row.id;
      delete from public.creator_accounts where id=account_row.id;
      remapped_accounts:=remapped_accounts+1;
    else
      update public.creator_accounts set creator_profile_id=p_target_creator_profile_id,
        released_at=case when released_at is null and target_has_current then now() else released_at end,
        updated_at=now() where id=account_row.id;
      if account_row.released_at is null and not target_has_current then target_has_current := true; end if;
      transferred_accounts:=transferred_accounts+1;
    end if;
    survivor_account_id:=null;
  end loop;
  update public.creator_works set creator_profile_id=p_target_creator_profile_id
    where creator_profile_id=p_source_creator_profile_id;
  update public.creator_profile_events set creator_profile_id=p_target_creator_profile_id where creator_profile_id=p_source_creator_profile_id;
  update public.creator_legacy_followup_history set creator_profile_id=p_target_creator_profile_id where creator_profile_id=p_source_creator_profile_id;
  update public.creator_legacy_payment_history set creator_profile_id=p_target_creator_profile_id where creator_profile_id=p_source_creator_profile_id;
  delete from public.creator_profiles where id=p_source_creator_profile_id;
  return jsonb_build_object('source_creator_profile_id',p_source_creator_profile_id,
    'target_creator_profile_id',p_target_creator_profile_id,
    'transferred_accounts',transferred_accounts,'deduplicated_accounts',remapped_accounts);
end $function$;

drop function if exists public.create_influencer_with_followup(jsonb, jsonb);

alter table public.influencers drop constraint if exists influencers_city_check;
alter table public.creator_profiles drop column if exists manager_contact_number;
alter table public.creator_profiles drop column if exists manager_email;
alter table public.creator_profiles drop column if exists audience_location;
alter table public.creator_profiles drop column if exists city;
alter table public.influencers drop column if exists manager_contact_number;
alter table public.influencers drop column if exists manager_email;
alter table public.influencers drop column if exists audience_location;
alter table public.influencers drop column if exists city;
drop index if exists public.creator_accounts_one_primary_uidx;
alter table public.creator_accounts drop column if exists is_primary;

commit;
