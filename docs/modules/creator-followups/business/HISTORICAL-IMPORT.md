# Creator historical import

## Current state

The private import files are `private-imports/creator-history/creators.csv` and `works.csv`. The current batch has 153 creator rows and 199 work rows: 141 creators have at least one row and 12 have none. Every work row is a separate collaboration; the generator preserves original row order and source line numbers, including line 121. It does not deduplicate works.

The import preview finds 14 populated AD Rights slots. Every populated slot is a separate, approved post-work AD Rights purchase. The slot's months and monthly rate are preserved. Approval is an imported fact, so the import creates no Founder request or approval event. No AD Rights payment history is inferred.

All work rows are Completed/Paid. For historical Creator Spend, a known `final_amount` supplies the paid amount when `total_paid_amount` is blank; rows without either amount remain unknown. This applies only to historical work and does not infer payment for post-work AD Rights. The current batch has 199 known historical paid amounts, totalling INR 1,673,100. Ten creator rows have unknown follower counts. Blank creator teams default to `SOCIAL`.

The reset/import is complete. GLASAFE now has 153 profiles and current accounts, 199 works (all payment_complete), and 14 approved post-work AD Rights purchases. Relationship status matches the work rows: 141 profiles are previously_worked and 12 are not_worked_yet. All 14 rights purchases preserve their months and monthly rates. Migration 099 is applied as 20261229122656; the updated app was deployed at 71964456f581e908e27cd131d5481edcecc96fb6; migration 104 is applied as 20261229150405 and retired the legacy Creator and Content Delivery schema. Postflight confirmed the retired objects and columns are absent and the metrics and payable-balance read paths work.

Creator Storage objects were removed separately from the Storage service after backup; the live private Creator bucket has no remaining objects. Historical contract, invoice, and Execution detail uploads remain available through retained work-scoped tables and routes. Uploading a later file does not reopen a completed work or trigger an approval.

## CSV contracts

### Creators

One row per Instagram username. Creator contact information appears only in this file. The importer generates profile URLs and IDs, creates one current account per creator, assigns Anjali Dash, defaults blank teams to `SOCIAL`, and leaves unknown follower counts NULL.

```csv
instagram_username,creator_name,location,creator_phone,creator_email,content_categories,content_language,followers_count,creator_team
```

### Works

One row per historical collaboration. `PROFILE URL` and `instagram_username` must identify the same account. The work's supplied date is kept as entered; when the exact date cannot be recovered, the CSV's agreed 04 Nov 2026 date is the historical placeholder. The importer assigns work numbers per creator in CSV row order.

```csv
PROFILE URL,instagram_username,work_name,work_date,handler,collaboration_type,work_status,creator_quoted_amount,final_amount,videos,photos,stories,ad_rights_1_months,ad_rights_1_monthly_rate,ad_rights_2_months,ad_rights_2_monthly_rate,ad_rights_3_months,ad_rights_3_monthly_rate,execution_date,execution_links,products,product_cost,delivery_cost,total_paid_amount,payment_status,paid_date
```

| Fields | Import behavior |
|---|---|
| Creator matching | Match by normalized Instagram username and validate it against the profile URL. Do not match by name. |
| Work rows | Preserve every CSV row as its own work. Generate work IDs and per-creator work numbers. |
| Handler and team | Resolve `Anjali Dash` as the handler. Blank creator team values use `SOCIAL`. |
| Status | Require `Completed` and `Paid`; create a closed historical work without active deadlines or approval steps. |
| Quotes | Preserve `creator_quoted_amount` as the original quote and `final_amount` as the final rate. Keep each blank amount unknown. |
| Deliverables | Preserve explicit video, photo, and story counts. Blank counts stay unknown; no video units are fabricated. |
| AD Rights slots | Each populated month/rate pair creates a separate `ADDITIONAL` post-work purchase with `approved` status. The monthly rate multiplied by months is the purchase total. It creates no payment, invoice, notification, or Founder approval row. |
| Execution | Preserve valid HTTP(S) links for normalized Execution and keep all source text, including non-URL text, in historical work data. Preserve supplied products and costs. |
| Payment amount | Preserve a supplied `total_paid_amount`. For historical rows marked Completed/Paid, use a known `final_amount` when `total_paid_amount` is blank; if both are blank, keep spend unknown. Do not infer expenditure from a Creator quote or AD Rights approval. |

## Imported workflow and later updates

- Approach and Negotiation are displayed as completed historical stages.
- Founder approval is bypassed; no offers, approval requests/decisions, payment-release requests, notifications, reminders, or follow-ups are created.
- Execution has a confirmed historical baseline. Later execution detail revisions and supplemental contract files use the existing historical update path.
- Historical invoice, contract, and other files can be attached later from Work Details. File attachment does not reopen the completed work, create a payable, change payment totals, or trigger approval.
- Additional post-work AD Rights purchases in the CSV are already approved historical purchase records. Their installment/payment history is not invented; new purchases can still use the normal approval workflow.
- Creator relationship status is derived only from imported work: any work means `previously_worked`; no work means `not_worked_yet`.

## Completed cutover sequence

1. Validated both CSVs and the generated atomic import SQL.
2. Deployed the updated app before profile cleanup and legacy retirement.
3. Took the pre-cutover database and Creator Storage backups.
4. Rechecked the active Anjali Dash account, source counts, and generated SQL preflight.
5. Applied the reset/import transaction and verified Creator, account, completed-work, relationship, Execution, and approved-rights state.
6. Removed old Creator Storage objects through the Supabase Storage service, not SQL.
7. Applied migration 104 after the updated app was deployed; its preflight and postflight confirmed the safe physical retirement.

The offline preview/generator is backend/scripts/prepare-creator-history-import.js. It writes only an ignored SQL file under private-imports/creator-history/ and never connects to Supabase or Storage.
