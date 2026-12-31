-- Additional AD Rights purchases are approved from their terms and execution link.
-- Invoice evidence belongs to actual payable installments in creator_payable_invoice_files.

drop trigger if exists creator_rights_purchase_invoice_files_guard
  on public.creator_rights_purchase_invoice_files;
drop trigger if exists creator_rights_invoice_files_archived_work_guard
  on public.creator_rights_purchase_invoice_files;
drop trigger if exists creator_rights_invoice_set_lock_after_insert
  on public.creator_rights_purchase_invoice_files;
drop trigger if exists creator_rights_invoice_set_reset_after_delete
  on public.creator_rights_purchase_invoice_files;
drop trigger if exists creator_rights_invoice_work_update
  on public.creator_rights_purchase_invoice_files;

-- This helper was shared by payable and purchase invoice tables. Keep payable
-- archive protection while removing its obsolete purchase-table branch.
create or replace function public.guard_archived_work_invoice_file_write()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare work_id uuid;
begin
  if tg_table_name <> 'creator_payable_invoice_files' then
    raise exception using errcode = '23514', message = 'Unsupported Creator invoice file table';
  end if;
  if tg_op = 'DELETE' then
    select creator_work_id into work_id from public.creator_payables where id = old.payable_id;
  else
    select creator_work_id into work_id from public.creator_payables where id = new.payable_id;
  end if;
  if work_id is not null and exists (
    select 1 from public.creator_works where id = work_id and archived_at is not null
  ) then
    raise exception using errcode = '23514', message = 'Archived creator work files are read-only';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

drop function if exists public.guard_creator_rights_purchase_invoice_files();
drop function if exists public.lock_creator_rights_invoice_set_after_insert();
drop function if exists public.reset_creator_rights_invoice_set_after_founder_delete();
drop function if exists public.capture_creator_rights_invoice_update();
drop function if exists public.guard_creator_work_archive_approved_rights_invoice();

alter table public.creator_rights_purchases
  drop column if exists invoice_set_locked_at;

drop table if exists public.creator_rights_purchase_invoice_files;
