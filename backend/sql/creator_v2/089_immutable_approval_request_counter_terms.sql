-- Correct structured quotation RPCs without mutating immutable approval request snapshots.
-- Structured counter terms remain on the created offer and decision snapshots.
begin;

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
  counter_offer_id uuid;
  v_pricing_mode text;
  v_terms_snapshot jsonb;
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
  return result;
end;
$$;

revoke all on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) from public, anon, authenticated;
grant execute on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) to service_role;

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
  end if;

  result := public.respond_to_creator_offer(
    p_creator_work_id, p_action, p_content_amount, p_ad_rights_amount, p_note, p_actor_id
  );

  if p_commercial_terms is not null then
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

revoke all on function public.respond_to_creator_offer_v2(uuid, text, numeric, numeric, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.respond_to_creator_offer_v2(uuid, text, numeric, numeric, text, uuid, jsonb) to service_role;

commit;
