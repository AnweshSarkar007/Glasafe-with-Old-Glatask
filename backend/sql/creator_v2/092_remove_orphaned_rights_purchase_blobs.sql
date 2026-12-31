-- Remove only the blob registry rows for the two deleted purchase-stage objects.
-- Stop if either path has regained an alias or any live document association.
do $$
begin
  if exists (
    select 1 from public.creator_document_path_aliases a
    where (a.canonical_bucket = 'creator-private-documents' and a.canonical_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )) or (a.source_bucket = 'creator-private-documents' and a.source_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    ))
  ) or exists (
    select 1 from public.creator_payable_invoice_files f
    where f.storage_bucket = 'creator-private-documents' and f.storage_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )
  ) or exists (
    select 1 from public.creator_work_execution_contract_files f
    where f.storage_bucket = 'creator-private-documents' and f.storage_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )
  ) or exists (
    select 1 from public.creator_accepted_deal_reconciliations f
    where f.evidence_storage_bucket = 'creator-private-documents' and f.evidence_storage_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )
  ) or exists (
    select 1 from public.creator_legacy_payment_history f
    where (f.invoice_storage_bucket = 'creator-private-documents' and f.invoice_storage_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )) or (f.payment_contract_storage_bucket = 'creator-private-documents' and f.payment_contract_storage_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    ))
  ) or exists (
    select 1 from public.creator_legacy_document_copies f
    where (f.source_bucket = 'creator-private-documents' and f.source_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )) or (f.target_bucket = 'creator-private-documents' and f.target_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    ))
  ) or exists (
    select 1 from public.creator_legacy_document_copy_aliases f
    where (f.source_bucket = 'creator-private-documents' and f.source_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    )) or (f.canonical_source_bucket = 'creator-private-documents' and f.canonical_source_path in (
      'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
      'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
    ))
  ) or exists (
    select 1 from public.creator_work_approaches w
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(w.communication_files) = 'array' then w.communication_files else '[]'::jsonb end
    ) file
    where coalesce(file->>'storage_bucket', 'GlasafeOPS') = 'creator-private-documents'
      and file->>'path' in (
        'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
        'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
      )
  ) then
    raise exception 'Purchase-stage blob cleanup stopped: a live document reference exists';
  end if;
end;
$$;

drop trigger if exists creator_document_blobs_immutable on public.creator_document_blobs;
delete from public.creator_document_blobs
where storage_bucket = 'creator-private-documents'
  and storage_path in (
    'content-addressed/d5/d5c02854a57b065ac1d54f0001e8babf3498ed9b4da30133bf85ef8b8980f19e',
    'content-addressed/74/74d8d758ad0ea77f1bfa17d4ee51f6f41167147cbdfa040fb3f141b28a350a79'
  );
create trigger creator_document_blobs_immutable
before update or delete on public.creator_document_blobs
for each row execute function public.prevent_creator_document_blob_mutation();
