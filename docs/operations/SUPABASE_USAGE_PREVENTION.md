# GLASAFE OPS usage prevention plan

Updated 29 December 2026. GlaTask offline reminders retired. Disk usage and the ABC RPC optimization are documented in section 5.

## 1. Identify the quota before changing workloads

The owner and backend maintainer should open [GLASAFE Usage](https://supabase.com/dashboard/org/lptvplwapoprgxesnljt/usage) and the banner detail together. Capture the billing dates, affected metric, used and included units, daily trend, project breakdown, spend cap, and any restriction or grace deadline. Compare the previous cycle and billing email. [Supabase documents persistent warnings](https://supabase.com/docs/guides/platform/billing-faq). If all metrics are under quota, verify whether the notice refers to a previous cycle before changing anything for billing reasons.

The earlier 24-hour sample showed a healthy project and zero HTTP 402 responses. Neither establishes remaining quota. Record the top contributors in the same units as the flagged metric. Use aggregated data only.

| Flagged metric | Evidence to collect | First candidate change |
| --- | --- | --- |
| Egress | Outbound bytes by service, route and day. Sample server response sizes when log lengths are absent. | Reduce the largest repeated payloads, then compare bytes per user action. |
| Logs | Ingest volume by source, separately from bytes scanned by log queries | Remove repetitive success output or narrow expensive searches while retaining errors and audit records. |
| Realtime | Messages and peak connections by project, with reconnect rates | Check subscription ownership and duplicate reconnects. |
| Disk or file storage | Provisioned disk, database growth and bucket growth separately | Identify the growth source. Require a separate retention and recovery review before deletion. |
| Other | Use the named metric's billing definition and matching telemetry | Choose a fix only once usage is attributable. |

For Supabase Postgres, separate database size from provisioned disk: disk usage also includes WAL and system files. Provisioned disks do not shrink after deleting rows or running ordinary vacuum. Current Supabase guidance says an eligible Postgres version upgrade right-sizes the disk to 1.2× database size, with an 8 GB minimum; the upgrade causes downtime. Check the Database/WAL/System distribution and plan a maintenance window before using that path. See [Database and disk size](https://supabase.com/docs/guides/platform/database-size).

If restrictions are active, identify the affected operations immediately. Pause only a confirmed nonessential source with owner approval and a recovery plan. Keep the spending cap and plan unchanged by default.

## 2. Retire offline reminders

GLASAFE migration `retire_gla_task_offline_reminders` removed the named Cron job and made the old RPC return zero. Existing clients can still generate HTTP traffic until they restart with current code. The previous sample of 3,009 calls per day did not identify the exceeded quota. A later hourly sample showed 68 calls on Jio and 4 on Render. Network labels alone cannot identify the exact processes.

GlaTask computes active deadlines on screen. Socket.IO sends task change events to connected users. No notification polling or server sweep is required. After deployment, investigate any continuing requests to `/rest/v1/rpc/gla_task_emit_due_reminders` by network and runtime version. Retire the compatibility function only once old callers are gone.

## 3. Investigate other sources only where measurement supports it

- Shopify had 2,948 customer POSTs in two bursts. Check the actual scheduler, mode, batch sizes, response bytes and changed rows. The internal route defaults to all customers. If repeated full runs are confirmed, compare incremental updates with a full reconciliation, including store credit and last-order dates. Advance the checkpoint only after success and retain a bounded overlap for late changes.
- Creator Work List showed 100 of 220 loaded. Check initial paging, refreshes and reconnects separately. Measure bytes and calls per open before optimizing. Preserve directory-wide priority, badge counts and search. Confirm #12 appears when searching by creator with all statuses. Investigate a missing row separately from billing.

## 4. Detect recurrence and verify recovery

Proposed thresholds for review. Assign one operations owner and a backup. Check daily against a supported usage feed or the Usage dashboard until automation is available. Send a single alert per threshold with metric, remaining units, forecast, owner and next action.

- For cumulative quotas, warn at 70%, escalate at 85%, and act at 95% or when projected exhaustion is within 48 hours. Also warn if the last seven days' average projects an overage before reset. For peak or capacity limits, track actual utilization directly.
- Flag continuing legacy reminder calls after rollout. Verify zero scheduled jobs and no idle page notification requests. Check the next deadline, IST midnight, tab return, reconnect and read state on isolated tasks.
- Track Shopify runs against the confirmed schedule. Alert on overlapping runs or missed completion. Review the measured quota after one hour, 24 hours, seven days and the next billing reset.
- If incremental sync misses data, revert to the prior schedule and reconcile the affected window. Roll back any list optimization that loses rows or changes priority.

## 5. GLASAFE disk and query-performance snapshot (2026-12-29)

- The Infrastructure screenshot showed 4.27 GB used on a 12 GB provisioned disk. The database itself was about 3.06 GiB; Storage object bodies are separate from Postgres disk. The project was not using 12 GB of database data or above the included 8 GB by occupied bytes. The displayed overage is because 12 GB is provisioned and billing follows provisioned capacity. Temporary block counters measure cumulative query I/O, not retained database data.
- Since `pg_stat_statements` reset on 2026-12-12, `get_abc_workspace_orders_paginated` ran 12,979 times with a 3,035 ms mean and 48,132 ms maximum. It accumulated 269,232,170 temporary blocks written and 419,215,328 read. A read-only plan showed a Sort/Unique over about 62,000 `SAVE_OUTCOME` events, with about 6,200 estimated distinct events. The Shopify contact-key CTE chain in the installed function was unreferenced and pruned by the planner; it was not the source of the measured RPC work.
- Applied migration `20261229131834` (`optimize_abc_workspace_order_performance`) to group duplicate `SAVE_OUTCOME` events by the prior deduplication key before the work summaries, preserving the previous actor-name tie-break. The exact duplicate `public.idx_shopify_created_at` index was removed after checking its definition and the valid, scanned `idx_shopify_founder_customers_range_lookup` sibling. The removed index occupied about 11 MB; the scanned sibling remains. Supabase's performance issue check is now clear.
- Latency and temporary I/O have not yet been measured after the change. Compare `pg_stat_statements` after normal traffic accumulates; no expensive production RPC execution was used for verification. The provisioned disk remains 12 GB, so this index cleanup does not change the disk overage. No rows, compute, disk size, billing settings or deployment were changed. Use Supabase Observability before deciding on a compute upgrade.