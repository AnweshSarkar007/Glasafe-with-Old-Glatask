begin;
drop function if exists public.decide_creator_approval_request_v2(uuid, text, uuid, text, numeric, numeric, jsonb);
commit;
