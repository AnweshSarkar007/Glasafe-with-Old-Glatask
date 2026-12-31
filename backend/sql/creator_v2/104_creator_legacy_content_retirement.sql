-- Retire empty legacy Creator tables, snapshots and the unused Content Delivery tracker.
-- Normalized Creator works, history, rights, payments and future document uploads remain live.
begin;

do $$
declare
  table_name text;
  row_count bigint;
begin
  foreach table_name in array array[
    'influencers',
    'influencer_followups',
    'creator_legacy_source_history',
    'creator_legacy_data_lineage',
    'creator_legacy_payment_history',
    'creator_legacy_followup_history',
    'creator_negotiation_round_history',
    'creator_legacy_document_copies',
    'creator_legacy_document_copy_aliases',
    'creator_accepted_deal_reconciliations',
    'creator_document_blobs',
    'creator_document_path_aliases',
    'creator_work_content_units',
    'creator_content_unit_events',
    'creator_content_publications'
  ] loop
    if to_regclass('public.' || table_name) is not null then
      execute format('select count(*) from public.%I', table_name) into row_count;
      if row_count <> 0 then
        raise exception 'Refusing to retire public.%: found % rows', table_name, row_count;
      end if;
    end if;
  end loop;

  if to_regclass('public.creator_works') is not null and exists (select 1 from public.creator_works where legacy_influencer_id is not null) then
    raise exception 'Refusing to drop creator_works.legacy_influencer_id while linked work rows remain';
  end if;
  if exists (select 1 from public.creator_profiles where legacy_profile_data <> '{}'::jsonb) then
    raise exception 'Refusing to drop creator_profiles.legacy_profile_data while profile snapshots contain data';
  end if;
  if exists (select 1 from public.creator_profiles where highest_reel_views is not null) then
    raise exception 'Refusing to drop creator_profiles.highest_reel_views while values remain';
  end if;
  if exists (select 1 from public.creator_accepted_deals where source_influencer_id is not null) then
    raise exception 'Refusing to drop creator_accepted_deals.source_influencer_id while source links remain';
  end if;
end;
$$;

-- Views must be removed before their empty legacy and content sources.
drop view if exists public.creator_legacy_acceptance_reconciliation;
drop view if exists public.creator_legacy_followup_reconciliation;
drop view if exists public.creator_legacy_migration_reconciliation;
drop view if exists public.creator_legacy_payment_reconciliation;
drop view if exists public.creator_legacy_rights_reconciliation;
drop view if exists public.creator_legacy_latest_source_snapshot;
drop view if exists public.creator_work_content_status;
drop view if exists public.creator_content_unit_status;

-- Remove obsolete RPCs that return the composite row types before dropping their tables.
drop function if exists public.add_creator_content_publication(uuid, uuid, text, date, uuid);
drop function if exists public.record_creator_content_unit_event(uuid, uuid, text, date, text, uuid);
drop function if exists public.register_creator_document_blob(text, bigint, text, text);

-- Remove work triggers that bridged normalized writes back to retired ledgers.
drop trigger if exists creator_work_0_legacy_counter_bridge on public.creator_works;
drop trigger if exists creator_work_enqueue_pending_price_request on public.creator_works;
drop trigger if exists creator_works_legacy_source_lineage on public.creator_works;
drop trigger if exists creator_works_record_negotiation_decision_history on public.creator_works;

-- Replace functions whose bodies read the retired work column or content view.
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
  if work_row.creator_profile_id is not null then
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

revoke all on function public.assign_creator_to_work_native(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.assign_creator_to_work_native(uuid, uuid, text, uuid) to service_role;
revoke all on function public.assign_creator_to_work(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.assign_creator_to_work(uuid, uuid, text, uuid) to service_role;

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
  delete from public.creator_profiles where id=p_source_creator_profile_id;
  return jsonb_build_object('source_creator_profile_id',p_source_creator_profile_id,
    'target_creator_profile_id',p_target_creator_profile_id,
    'transferred_accounts',transferred_accounts,'deduplicated_accounts',remapped_accounts);
end;
$function$;

create or replace function public.refresh_creator_profile_relationship_status(p_creator_profile_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  has_current_work boolean;
  has_prior_work boolean;
begin
  select exists (
    select 1 from public.creator_works work
    where work.creator_profile_id = p_creator_profile_id
      and not work.is_historical
      and work.archived_at is null
      and coalesce(work.work_status, 'not_started') not in ('payment_complete', 'cancelled', 'rejected')
  ) into has_current_work;

  select exists (
    select 1 from public.creator_works work
    where work.creator_profile_id = p_creator_profile_id
      and work.work_status not in ('cancelled', 'rejected')
  ) into has_prior_work;

  update public.creator_profiles profile
  set previously_worked = coalesce(profile.previously_worked, false) or has_prior_work,
      relationship_status = case
        when has_current_work then 'currently_working'
        when has_prior_work or profile.previously_worked then 'previously_worked'
        else 'not_worked_yet'
      end,
      updated_at = now()
  where profile.id = p_creator_profile_id
    and profile.merged_into_creator_profile_id is null
    and (
      profile.relationship_status is distinct from case
        when has_current_work then 'currently_working'
        when has_prior_work or profile.previously_worked then 'previously_worked'
        else 'not_worked_yet'
      end
      or (has_prior_work and not coalesce(profile.previously_worked, false))
    );
end;
$$;

-- Keep the previous normalized merge/import semantics while removing all source snapshots.
create or replace function public.get_creator_metrics()
returns jsonb
language sql
security invoker
set search_path = ''
as $$
  with payable_totals as (
    select
      coalesce(sum(coalesce(p.creator_amount, 0) + coalesce(p.ad_rights_amount, 0)) filter (
        where p.status in ('pending', 'approved', 'paid')
          and exists (select 1 from public.creator_payable_invoice_files f
            where f.payable_id = p.id and f.deleted_at is null)
      ), 0)::numeric(14,2) as invoiced_amount,
      coalesce(sum(coalesce(p.ad_rights_amount, 0)) filter (
        where p.status in ('pending', 'approved', 'paid')
          and exists (select 1 from public.creator_payable_invoice_files f
            where f.payable_id = p.id and f.deleted_at is null)
      ), 0)::numeric(14,2) as invoiced_rights_amount,
      coalesce(sum(case when not coalesce(work.is_historical, false) then coalesce(p.creator_amount, 0) else 0 end
        + coalesce(p.ad_rights_amount, 0)) filter (where p.status = 'paid'), 0)::numeric(14,2) as paid_amount,
      coalesce(sum(coalesce(p.ad_rights_amount, 0)) filter (where p.status = 'paid'), 0)::numeric(14,2) as paid_rights_amount
    from public.creator_payables p
    left join public.creator_works work on work.id = p.creator_work_id
  ),
  historical_amounts as (
    select coalesce(sum(case
      when coalesce(work.work_data->>'total_paid_amount', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
        then (work.work_data->>'total_paid_amount')::numeric
      else 0 end), 0)::numeric(14,2) as paid_amount,
      coalesce(sum(case
        when coalesce(work.work_data->>'product_cost', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
          then (work.work_data->>'product_cost')::numeric
        when coalesce(work.work_data->>'execution_product_cost', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
          then (work.work_data->>'execution_product_cost')::numeric
        else 0 end), 0)::numeric(14,2) as product_amount,
      coalesce(sum(case
        when coalesce(work.work_data->>'delivery_cost', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
          then (work.work_data->>'delivery_cost')::numeric
        when coalesce(work.work_data->>'execution_delivery_cost', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
          then (work.work_data->>'execution_delivery_cost')::numeric
        else 0 end), 0)::numeric(14,2) as delivery_amount
    from public.creator_works work
    where work.is_historical
  ),
  current_product_cost as (
    select coalesce(sum(case
      when coalesce(product.value->>'quantity', '') ~ '^[1-9][0-9]*$'
        and coalesce(product.value->>'unit_price', '') ~ '^[0-9]+([.][0-9]{1,2})?$'
        then (product.value->>'quantity')::numeric * (product.value->>'unit_price')::numeric
      else 0 end), 0)::numeric(14,2) as amount
    from public.creator_work_executions execution
    join public.creator_works work on work.id = execution.creator_work_id
    cross join lateral jsonb_array_elements(case
      when jsonb_typeof(execution.products) = 'array' then execution.products else '[]'::jsonb end) product(value)
    where not work.is_historical
  )
  select jsonb_build_object(
    'total_creators', (select count(*)::text from public.creator_profiles where merged_into_creator_profile_id is null),
    'total_invoiced_creator_amount', payable_totals.invoiced_amount::text,
    'total_paid_creator_amount', (historical_amounts.paid_amount + payable_totals.paid_amount)::text,
    'total_invoiced_ad_rights_amount', payable_totals.invoiced_rights_amount::text,
    'total_paid_ad_rights_amount', payable_totals.paid_rights_amount::text,
    'total_product_cost', (historical_amounts.product_amount + current_product_cost.amount)::text,
    'total_delivery_cost', historical_amounts.delivery_amount::text,
    'ads_running_currently', (select case when count(*) = count(ads_running_currently)
      then coalesce(sum(ads_running_currently), 0)::text else null end
      from public.creator_profiles where merged_into_creator_profile_id is null)
  )
  from payable_totals cross join historical_amounts cross join current_product_cost;
$$;

revoke all on function public.get_creator_metrics() from public, anon, authenticated;
grant execute on function public.get_creator_metrics() to service_role;

create or replace function public.guard_creator_accepted_deal_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.source_kind = 'handler_reconciliation' then
      raise exception using errcode = '23514', message = 'Handler reconciliation cannot create an actionable accepted deal';
    end if;
    if new.source_kind = 'legacy_import'
       and new.transfer_reconciliation_status not in ('linked', 'native_accepted') then
      new.historical_only := true;
    end if;
    if new.historical_only and (new.source_kind <> 'legacy_import'
       or new.transfer_reconciliation_status in ('linked', 'native_accepted')) then
      raise exception using errcode = '23514', message = 'Only unresolved imported accepted-deal records may be historical-only';
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' then
    raise exception using errcode = '23514', message = 'Accepted deal records cannot be deleted';
  end if;

  if old.historical_only = false and new.historical_only = true
     and old.is_current and new.is_current
     and (new.id, new.creator_work_id, new.accepted_offer_id, new.source_kind, new.source_record_id,
          new.source_version, new.source_hash, new.accepted_total, new.creator_amount, new.ad_rights_amount,
          new.amount_status, new.allocation_status, new.transfer_reconciliation_status, new.accepted_at,
          new.accepted_by, new.source_snapshot, new.is_current, new.superseded_at, new.created_at)
         is not distinct from
         (old.id, old.creator_work_id, old.accepted_offer_id, old.source_kind, old.source_record_id,
          old.source_version, old.source_hash, old.accepted_total, old.creator_amount, old.ad_rights_amount,
          old.amount_status, old.allocation_status, old.transfer_reconciliation_status, old.accepted_at,
          old.accepted_by, old.source_snapshot, old.is_current, old.superseded_at, old.created_at) then
    if old.source_kind <> 'legacy_import'
       or old.transfer_reconciliation_status in ('linked', 'native_accepted') then
      raise exception using errcode = '23514', message = 'Only unresolved imported accepted-deal records may be marked historical-only';
    end if;
    return new;
  end if;

  if old.historical_only then
    raise exception using errcode = '23514', message = 'Historical accepted-deal records cannot be modified or superseded';
  end if;

  if (new.id, new.creator_work_id, new.accepted_offer_id, new.source_kind, new.source_record_id,
      new.source_version, new.source_hash, new.accepted_total, new.creator_amount, new.ad_rights_amount,
      new.amount_status, new.allocation_status, new.transfer_reconciliation_status, new.accepted_at,
      new.accepted_by, new.source_snapshot, new.historical_only, new.created_at)
     is distinct from
     (old.id, old.creator_work_id, old.accepted_offer_id, old.source_kind, old.source_record_id,
      old.source_version, old.source_hash, old.accepted_total, old.creator_amount, old.ad_rights_amount,
      old.amount_status, old.allocation_status, old.transfer_reconciliation_status, old.accepted_at,
      old.accepted_by, old.source_snapshot, old.historical_only, old.created_at)
     or not old.is_current or new.is_current or new.superseded_at is null then
    raise exception using errcode = '23514', message = 'Accepted deal terms are immutable; only one-time supersession is allowed';
  end if;
  return new;
end;
$$;

-- Keep the live payable-balance contract without referencing retired source IDs.
create or replace view public.creator_payable_balances as
with payment_totals as (
  select p.creator_work_id, p.accepted_deal_id,
    coalesce(sum(p.amount) filter (where p.status = 'paid'), 0)::numeric(12,2) as paid_total,
    coalesce(sum(p.creator_amount) filter (where p.status = 'paid'), 0)::numeric(12,2) as paid_creator_amount,
    coalesce(sum(p.ad_rights_amount) filter (where p.status = 'paid'), 0)::numeric(12,2) as paid_ad_rights_amount,
    coalesce(sum(p.amount) filter (where p.status in ('draft', 'pending', 'approved')), 0)::numeric(12,2) as reserved_total
  from public.creator_payables p
  where p.rights_purchase_id is null
  group by p.creator_work_id, p.accepted_deal_id
), current_deals as (
  select d.id, d.creator_work_id, d.accepted_offer_id, d.accepted_total,
    d.creator_amount, d.ad_rights_amount, d.amount_status, d.allocation_status,
    d.transfer_reconciliation_status, d.historical_only,
    w.accepted_deal_id = d.id and d.amount_status = 'known'
      and d.allocation_status = 'itemized'
      and d.transfer_reconciliation_status in ('linked', 'native_accepted', 'handler_reconciled')
      and not d.historical_only as amount_available
  from public.creator_works w
  left join public.creator_accepted_deals d on d.creator_work_id = w.id and d.is_current
)
select w.id as creator_work_id,
  d.accepted_offer_id,
  case when d.amount_status = 'known' then d.accepted_total else null::numeric end::numeric(12,2) as accepted_total,
  case when d.amount_available then d.creator_amount else null::numeric end::numeric(12,2) as accepted_creator_total,
  case when d.amount_available then d.ad_rights_amount else null::numeric end::numeric(12,2) as accepted_ad_rights_total,
  coalesce(paid.paid_total, 0)::numeric(12,2) as paid_total,
  coalesce(paid.paid_creator_amount, 0)::numeric(12,2) as paid_creator_amount,
  coalesce(paid.paid_ad_rights_amount, 0)::numeric(12,2) as paid_ad_rights_amount,
  case when d.amount_available then greatest(d.creator_amount - coalesce(paid.paid_creator_amount, 0), 0) else null::numeric end::numeric(12,2) as outstanding_creator_amount,
  case when d.amount_available then greatest(d.ad_rights_amount - coalesce(paid.paid_ad_rights_amount, 0), 0) else null::numeric end::numeric(12,2) as outstanding_ad_rights_amount,
  coalesce(paid.reserved_total, 0)::numeric(12,2) as reserved_total,
  case when d.amount_available then greatest(d.accepted_total - coalesce(paid.paid_total, 0), 0) else null::numeric end::numeric(12,2) as outstanding_balance,
  case
    when coalesce(d.historical_only, false) then 'historical_only'
    when not coalesce(d.amount_available, false) then 'needs_reconciliation'
    when coalesce(paid.paid_total, 0) >= d.accepted_total then 'fully_paid'
    when coalesce(paid.paid_total, 0) > 0 then 'partially_paid'
    else 'unpaid'
  end as settlement_status,
  d.id as accepted_deal_id,
  coalesce(d.amount_available, false) as amount_available,
  d.transfer_reconciliation_status as reconciliation_status
from public.creator_works w
left join current_deals d on d.creator_work_id = w.id
left join payment_totals paid on paid.creator_work_id = w.id and paid.accepted_deal_id = d.id;

-- Drop source tables before their trigger functions so PostgreSQL can remove the old triggers.
drop table if exists public.creator_accepted_deal_reconciliations;
alter table public.creator_works drop column if exists legacy_influencer_id;
alter table public.creator_profiles drop column if exists legacy_profile_data;
alter table public.creator_profiles drop column if exists highest_reel_views;
alter table public.creator_accepted_deals drop column if exists source_influencer_id;

drop table if exists public.influencer_followups;
drop table if exists public.influencers;
drop table if exists public.creator_legacy_document_copy_aliases;
drop table if exists public.creator_legacy_followup_history;
drop table if exists public.creator_legacy_payment_history;
drop table if exists public.creator_legacy_source_history;
drop table if exists public.creator_legacy_data_lineage;
drop table if exists public.creator_negotiation_round_history;
drop table if exists public.creator_document_path_aliases;
drop table if exists public.creator_legacy_document_copies;
drop table if exists public.creator_document_blobs;
drop table if exists public.creator_content_unit_events;
drop table if exists public.creator_content_publications;
drop table if exists public.creator_work_content_units;

-- These are obsolete APIs or ledger writers. Current workflows use normalized RPCs.
drop function if exists public.guard_creator_content_ledger();
drop function if exists public.archive_legacy_creator(uuid, uuid, text);
drop function if exists public.guard_archived_legacy_creator_write();
drop function if exists public.capture_creator_legacy_followup_history();
drop function if exists public.capture_creator_legacy_payment_history();
drop function if exists public.capture_creator_legacy_source_history();
drop function if exists public.bridge_approved_legacy_team_counter();
drop function if exists public.decide_creator_approval_request_legacy(uuid, text, uuid, text, numeric, numeric);
drop function if exists public.delete_influencer_with_followups(uuid);
drop function if exists public.enqueue_legacy_creator_price_request();
drop function if exists public.enqueue_legacy_creator_rights_requests();
drop function if exists public.get_influencer_metrics();
drop function if exists public.guard_creator_legacy_document_copy_alias_insert();
drop function if exists public.prevent_creator_legacy_document_copy_alias_mutation();
drop function if exists public.prevent_creator_document_blob_mutation();
drop function if exists public.guard_creator_document_path_alias();
drop function if exists public.prevent_creator_document_path_alias_mutation();
drop function if exists public.prevent_creator_document_copy_ledger_mutation();
drop function if exists public.link_creator_work_legacy_lineage();
drop function if exists public.list_influencer_followups_page(uuid, integer, integer);
drop function if exists public.list_influencers_page(integer, integer);
drop function if exists public.list_influencers_page_by_team(integer, integer, text);
drop function if exists public.list_creator_profile_directory(text, text, text, numeric, integer, integer, boolean);
drop function if exists public.record_creator_negotiation_decision_history();
drop function if exists public.record_creator_negotiation_round_history();
drop function if exists public.guard_creator_accepted_deal_reconciliation_immutable();
drop function if exists public.reconcile_creator_accepted_deal(uuid, numeric, numeric, numeric, uuid, text, text, text, text, text, bigint);
drop function if exists public.reject_creator_legacy_source_write();
drop function if exists public.sync_creator_work_from_legacy_influencer();
drop function if exists public.save_creator_work_approach_draft(uuid, uuid, integer, jsonb, jsonb, numeric, numeric);
drop function if exists public.submit_creator_work_approach(uuid, uuid, integer);
drop function if exists public.submit_creator_work_approach_native(uuid, uuid, integer);

commit;
