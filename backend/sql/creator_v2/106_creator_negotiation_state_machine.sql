-- Keep Founder-counter revisions idempotent and finalize approved Team offers in one decision.
begin;

create or replace function public.reject_duplicate_creator_offer_for_founder_counter()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  work_row public.creator_works%rowtype;
  founder_offer public.creator_offers%rowtype;
  incoming_terms jsonb;
  founder_terms jsonb;
  override_terms text;
  same_terms boolean := false;
begin
  if new.offer_party not in ('CREATOR', 'TEAM') then return new; end if;

  select * into work_row from public.creator_works
  where id = new.creator_work_id for update;
  if not found or work_row.founder_decision is distinct from 'approved'
     or work_row.team_response_status is distinct from 'pending'
     or work_row.founder_offer_price is null then
    return new;
  end if;

  select * into founder_offer from public.creator_offers
  where creator_work_id = work_row.id and offer_party = 'FOUNDER'
    and total_amount = work_row.founder_offer_price
  order by round_number desc, created_at desc, id desc
  limit 1;
  if not found then return new; end if;

  incoming_terms := new.terms_snapshot->'commercial_terms';
  override_terms := nullif(current_setting('app.creator_offer_commercial_terms', true), '');
  if override_terms is not null then incoming_terms := override_terms::jsonb; end if;
  founder_terms := founder_offer.terms_snapshot->'commercial_terms';

  if incoming_terms is not null and founder_terms is not null then
    same_terms := incoming_terms = founder_terms;
  elsif incoming_terms is null then
    same_terms := new.content_amount is not distinct from founder_offer.content_amount
      and coalesce(new.ad_rights_amount, 0) = coalesce(founder_offer.ad_rights_amount, 0)
      and new.pricing_mode is not distinct from founder_offer.pricing_mode;
  end if;

  if new.content_amount + coalesce(new.ad_rights_amount, 0) = work_row.founder_offer_price
     and same_terms then
    raise exception using errcode = '23514',
      message = 'This matches the Founder offer. Accept it or change the offer terms.';
  end if;
  return new;
end;
$$;

revoke all on function public.reject_duplicate_creator_offer_for_founder_counter() from public, anon, authenticated, service_role;

drop trigger if exists creator_offer_reject_duplicate_founder_counter on public.creator_offers;
create trigger creator_offer_reject_duplicate_founder_counter
before insert on public.creator_offers
for each row execute function public.reject_duplicate_creator_offer_for_founder_counter();

create or replace function public.decide_creator_approval_request_v2(
  p_request_id uuid,
  p_action text,
  p_actor_id uuid,
  p_reason text default null,
  p_counter_content_amount numeric default null,
  p_counter_ad_rights_amount numeric default null,
  p_counter_commercial_terms jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
  request_row public.creator_approval_requests%rowtype;
  offer_row public.creator_offers%rowtype;
  counter_offer_id uuid;
  v_pricing_mode text;
  v_terms_snapshot jsonb;
  v_auto_accept_team_offer boolean := false;
  v_decided_at timestamptz;
begin
  if p_counter_commercial_terms is not null then
    if p_action <> 'countered'
       or p_counter_commercial_terms->>'schema_version' <> '2'
       or p_counter_commercial_terms->'pricing'->>'mode' not in ('PACKAGE', 'ITEMIZED', 'MIXED')
       or nullif(p_counter_commercial_terms->>'total_amount', '')::numeric
          is distinct from (p_counter_content_amount + coalesce(p_counter_ad_rights_amount, 0)) then
      raise exception using errcode = '23514', message = 'Founder counter amounts do not match versioned commercial terms';
    end if;
  end if;

  if p_action = 'approved' then
    select * into request_row from public.creator_approval_requests
    where id = p_request_id for update;
    if found and request_row.request_kind = 'PRICE'
       and request_row.source_kind = 'native' and request_row.target_kind = 'OFFER' then
      select * into offer_row from public.creator_offers
      where id = request_row.target_id and creator_work_id = request_row.creator_work_id
      for update;
      v_auto_accept_team_offer := found and offer_row.offer_party = 'TEAM';
    end if;
  end if;

  result := public.decide_creator_approval_request(
    p_request_id, p_action, p_actor_id, p_reason,
    p_counter_content_amount, p_counter_ad_rights_amount
  );

  if p_counter_commercial_terms is not null then
    counter_offer_id := nullif(result->>'counter_offer_id', '')::uuid;
    if counter_offer_id is null then
      raise exception using errcode = '23514', message = 'Founder counter offer was not created';
    end if;
    v_pricing_mode := p_counter_commercial_terms->'pricing'->>'mode';
    v_terms_snapshot := jsonb_build_object(
      'schema_version', 2,
      'commercial_terms', p_counter_commercial_terms,
      'founder_review_rule', 'founder_counter'
    );

    update public.creator_offers
    set pricing_mode = v_pricing_mode, terms_snapshot = v_terms_snapshot
    where id = counter_offer_id;

    update public.creator_approval_decisions
    set terms_snapshot = v_terms_snapshot || jsonb_build_object(
      'content_amount', p_counter_content_amount,
      'ad_rights_amount', p_counter_ad_rights_amount,
      'total_amount', p_counter_content_amount + coalesce(p_counter_ad_rights_amount, 0)
    )
    where creator_approval_request_id = p_request_id
      and action = 'countered' and actor_id = p_actor_id
      and recorded_at = (result->>'decided_at')::timestamptz;
  end if;

  if v_auto_accept_team_offer then
    v_decided_at := coalesce(nullif(result->>'decided_at', '')::timestamptz, now());
    update public.creator_works set
      founder_decision = 'approved',
      founder_decision_by = p_actor_id,
      founder_decision_at = v_decided_at,
      founder_offer_price = offer_row.total_amount,
      founder_decision_note = nullif(btrim(p_reason), ''),
      accepted_offer_id = offer_row.id,
      team_response_status = 'accepted',
      team_response_by = p_actor_id,
      team_response_at = v_decided_at,
      work_status = 'negotiation_complete',
      negotiation_started = true,
      updated_at = v_decided_at
    where id = request_row.creator_work_id;
    result := result || jsonb_build_object(
      'auto_accepted_team_offer', true,
      'accepted_offer_id', offer_row.id,
      'team_response_status', 'accepted',
      'work_status', 'negotiation_complete'
    );
  end if;

  return result;
end;
$$;

create or replace function public.respond_to_creator_offer_v2(
  p_creator_work_id uuid,
  p_action text,
  p_content_amount numeric default null,
  p_ad_rights_amount numeric default null,
  p_note text default null,
  p_actor_id uuid default null,
  p_commercial_terms jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
  new_offer_id uuid;
  request_id uuid;
  v_pricing_mode text;
  v_terms_snapshot jsonb;
  v_previous_commercial_terms text;
begin
  if p_commercial_terms is not null then
    if p_action <> 'renegotiate'
       or p_commercial_terms->>'schema_version' <> '2'
       or p_commercial_terms->'pricing'->>'mode' not in ('PACKAGE', 'ITEMIZED', 'MIXED')
       or p_content_amount is null
       or nullif(p_commercial_terms->'pricing'->>'content_total', '')::numeric is distinct from p_content_amount
       or nullif(p_commercial_terms->>'total_amount', '')::numeric
          is distinct from (p_content_amount + coalesce(p_ad_rights_amount, 0)) then
      raise exception using errcode = '23514', message = 'Team counter amounts do not match versioned commercial terms';
    end if;
    v_previous_commercial_terms := current_setting('app.creator_offer_commercial_terms', true);
    perform pg_catalog.set_config('app.creator_offer_commercial_terms', p_commercial_terms::text, true);
  end if;

  result := public.respond_to_creator_offer(
    p_creator_work_id, p_action, p_content_amount, p_ad_rights_amount, p_note, p_actor_id
  );

  if p_commercial_terms is not null then
    perform pg_catalog.set_config('app.creator_offer_commercial_terms', coalesce(v_previous_commercial_terms, ''), true);
    new_offer_id := nullif(result->>'offer_id', '')::uuid;
    request_id := nullif(result->>'approval_request_id', '')::uuid;
    if new_offer_id is null or request_id is null then
      raise exception using errcode = '23514', message = 'Team counter offer or Founder request was not created';
    end if;
    v_pricing_mode := p_commercial_terms->'pricing'->>'mode';
    v_terms_snapshot := jsonb_build_object(
      'schema_version', 2,
      'commercial_terms', p_commercial_terms,
      'founder_review_rule', 'negotiation_started'
    );

    update public.creator_offers
    set pricing_mode = v_pricing_mode, terms_snapshot = terms_snapshot || v_terms_snapshot
    where id = new_offer_id;
  end if;
  return result;
end;
$$;

revoke all on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) from public, anon, authenticated;
grant execute on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) to service_role;
revoke all on function public.respond_to_creator_offer_v2(uuid, text, numeric, numeric, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.respond_to_creator_offer_v2(uuid, text, numeric, numeric, text, uuid, jsonb) to service_role;

commit;
