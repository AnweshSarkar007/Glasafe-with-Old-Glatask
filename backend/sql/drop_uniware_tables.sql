-- Destructive cleanup for the retired Uniware integration.
-- Apply only after the app route/script removal is deployed and the owner accepts
-- deleting the existing Uniware history. Live counts on 2026-12-27: 100 rows.
-- No CASCADE is used so any unexpected external dependency aborts the cleanup.
begin;

drop table if exists public.uniware_order_events;
drop table if exists public.uniware_shipments;
drop table if exists public.uniware_order_items;
drop table if exists public.uniware_sync_runs;
drop table if exists public.uniware_orders;

commit;
