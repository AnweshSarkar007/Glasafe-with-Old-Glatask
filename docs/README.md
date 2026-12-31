# Project and documentation index

## Purpose

Glasafe Ops is an internal order-operations dashboard for a D2C e-commerce business in India. Customer service, operations, warehouse staff, administrators, team leads, and the founder use it for order handling, delivery exceptions, work queues, reports, and collaboration.

The repository has one Express 5 service in backend/ serving a multi-page frontend in frontend/, backed by Supabase Postgres and Storage. [AGENTS.md](../AGENTS.md) is the shared agent instruction source. The [engineering guide](architecture/ENGINEERING.md) records implementation, deployment, environment, and verification details. The archived project brain retains older running notes.

## Sources of truth and durable rules

- Render dashboard configuration is authoritative. A push to origin/main triggers deployment, so pushing requires an explicit owner request.
- Repository SQL under backend/sql/ does not change Supabase. SQL rollout and live database harnesses require explicit task scope and target verification.
- Order and courier uploads preserve source mapping. Canonical status resolution lives in backend/services/courierStatus.js, with Delhivery ahead of Shadowfax and Shiprocket.
- Creator operations use normalized creator_profiles and creator_works. Work assignment, offers, approvals, execution, delivery, payables, rights, and follow-ups are work-scoped. The previous imported accepted-deal records, including 71 unresolved and two linked records, were removed during the 2026-12-29 reset; the refreshed historical batch has no accepted-deal rows or negotiation history.
- Creator Spend counts paid work quotation and paid AD Rights. Product and delivery costs are separate. Payable invoice sets freeze at submission. AD Rights purchase approval does not require an invoice, while payable installments retain invoice evidence.
- Historical Creator imports stay outside approval, reminder, notification, and payment-release workflows. Their source CSVs and reset SQL remain in ignored private-imports/creator-history/.
- Verify service availability before claiming a Render hostname is live. Do not infer deployed behavior from local source or live database state from repository SQL.

## Maintained docs

- [Engineering guide](architecture/ENGINEERING.md)
- [Deployment guide](operations/DEPLOYMENT.md)
- [Testing guide](operations/TESTING.md)
- [HTTP routes and permissions](reference/API_ROUTES.md)
- [Product and SKU mapping](reference/PRODUCT_MAPPING.md)
- [Timezones and date ranges](reference/TIMEZONES_AND_DATE_RANGES.md)
- [Legacy Creator import CSV header template](reference/influencer_import_template.csv)
- [Architecture diagram and renderer](architecture/architecture.png), [SVG](architecture/architecture.svg), and [renderer script](architecture/render-architecture.ps1)
- [ABC retention rollout](modules/abc/RETENTION_WINDOW_ROLLOUT.md)
- [COD confirmation rollout](modules/cod-confirmation/ROLLOUT.md)
- [Creator follow-ups](modules/creator-followups/README.md)
- [GlaTask rollout](modules/glatask/ROLLOUT.md), [workbook mapping](modules/glatask/WORKBOOK_MAPPING.md), and [code map](modules/glatask/CODE_MAP.md)
- [Incentive references](modules/incentives/README.md)
- [Supabase usage prevention](operations/SUPABASE_USAGE_PREVENTION.md)

## Current work and assumptions

- The Creator quotation upgrade has owner-defined release gates in .ralph/job-20261226-121122-111/STATE.md. That job remains active until its acceptance is complete.
- The historical Creator CSV files and generated reset SQL remain local and ignored. The 2026-12-29 restore baseline imported 153 profiles and 199 completed works, with 14 approved post-work AD Rights purchases. As of 2026-12-30, the live work table has 202 rows, including six works reopened at payment-pending for invoice submission and Founder approval. One duplicate historical work was consolidated; its creator now has one work, the existing three-month post-work AD Rights purchase, and a new one-month purchase awaiting Founder approval. New historical document uploads remain available in Work Details without reopening a work.
- Reusable tests belong in backend/test/. Job-specific acceptance evidence belongs with its Ralph job.

## Maintenance

Keep this page as the navigable project context and index. Put verified implementation details in focused module docs. Keep superseded plans and snapshots under [archive](archive/README.md). The active chronological record is [the worklog](WORKLOG.md), with older months linked from the archive index.
