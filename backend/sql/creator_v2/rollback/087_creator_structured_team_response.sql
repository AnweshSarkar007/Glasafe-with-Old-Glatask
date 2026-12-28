-- Remove the additive structured Team response overload.
begin;

drop function if exists public.respond_to_creator_offer_v2(uuid, text, numeric, numeric, text, uuid, jsonb);

commit;
