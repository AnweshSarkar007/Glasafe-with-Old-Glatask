-- Preserve structured commercial terms when a Founder counters an offer.
-- The legacy decision RPC remains the single transactional authority for
-- approval state and concurrency; this overload enriches its atomic result.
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

    update public.creator_approval_requests
    set terms_snapshot = terms_snapshot || jsonb_build_object(
      'counter_offer_id', counter_offer_id,
      'counter_terms', p_counter_commercial_terms,
      'counter_pricing_mode', v_pricing_mode
    )
    where id = p_request_id;
  end if;
  return result;
end;
$$;

revoke all on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) from public, anon, authenticated;
grant execute on function public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb) to service_role;

commit;
