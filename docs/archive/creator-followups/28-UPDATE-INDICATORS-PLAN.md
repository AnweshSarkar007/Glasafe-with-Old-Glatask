# Creator Update Indicators Plan

21 December 2026 · Planning only · No code or live database changes

## Status

Implemented locally and applied to GLASAFE on 2026-12-21; not deployed. Migrations 072-078 are applied. Focused frontend, API-access, service and settlement tests pass. Migration 078 allows any active employee with Creator Edit and Payment access to mark a Founder-approved installment paid, while preserving Founder access and database permission checks. No business records were changed by this rollout.

## Goal

Make work-stage updates visible to the assigned handler from the Work List, and show Founders how many actionable approval requests are waiting before they open the Founder Decision Dashboard.

The two cues represent different things:

- **Work List red dot:** one or more unread, meaningful work updates arrived from another employee during this assignment. Opening that work successfully clears the cue for the current handler.
- **Founder tab count:** number of pending, actionable Founder approval requests across price, AD Rights and payment. The count does not clear just because the dashboard is opened; decisions reduce it.

## Current behavior and source of truth

- Work List rows are rendered by `renderCreatorWorkDirectory` in `frontend/influencer-followup.html`. The directory response already includes work-level state, so unread cues should be included in that batch response rather than queried once per row.
- Founder requests are stored in `creator_approval_requests`, and decisions are append-only in `creator_approval_decisions`. The current queue loader paginates all requests by kind; `founderDecisionQueue.length` only covers price requests and is not the right count for the dashboard badge.
- `creator_work_assignment_history` stores assignment intervals. Its active interval ID distinguishes a current assignment from a previous assignment if a work is reassigned away and later returned to the same handler.
- The existing `creator_work_events` log is a broad snapshot audit stream. It also records unrelated/system updates, so it should not directly decide whether a handler has an unread cue. Explicit workflow write boundaries should emit scoped update events.
- GlaTask already has a tab cue/read-state pattern, including role-scoped service-only RPCs. Reuse its permission and race-handling lessons, but keep Creator records and read state in Creator tables.

## Proposed design

### 1. Persist meaningful updates for the assigned handler

Migrations 072-076 add one notification/receipt row per meaningful update and its recipient. The typed UUID source reference, work ID, actor ID, recipient employee ID, assignment interval ID, created time and `seen_at` are indexed for unread lookup and unique per source/recipient/interval. Decision and update source rows remain immutable; acknowledgement changes only `seen_at` from null to a timestamp. Migration 074 extends the source key for payment events; migrations 075-076 install workflow update triggers, capture offer acceptance and align the Founder decision trigger to that key.

Create the cue transactionally at the persisted action boundary, using a small service-only database helper or narrow triggers. Cover actions that change what the handler should do next:

- Founder approve, counter/re-negotiate and reject decisions for price, AD Rights and payment requests.
- Another handler's submitted offer, counter or accept response.
- Submitted Approach, uploaded Execution contract and confirmed Execution.
- Payable/AD Rights invoice submission, Founder approval/rejection, and paid events.
- Work assignment/reassignment when the new handler receives the work.

Route each update to the current assigned handler interval, excluding the actor when they are that handler. Do not create cues for local drafts, failed writes, page opens, refreshes, background projections or automatic safe-zone Team offers. A request sent to Founder by the handler is already represented as pending in the Founder queue; it does not need to notify the handler who sent it. Do not backfill existing updates; migration must not make existing work look newly updated.

Assignment is captured by interval ID. If a work moves from handler A to B, A's old cue is no longer current. If it later moves back to A, the new interval prevents an old cue from resurfacing. The new handler sees future updates recorded during their assignment.

### 2. Return unread state with Work List rows

Extend `listCreatorWorkDirectory` to include `has_unread_work_update` and the exact unread notification IDs for the signed-in, currently assigned handler. Batch the unread lookup across returned work IDs; do not issue per-row requests or load decision history for every row. Preserve existing pagination and filters.

Render a small red dot in the Work cell or next to its Open action. It should be visible without hover, use a title and accessible label such as "New work update", and not alter the work status. Multiple unseen updates on one work still show one dot.

### 3. Acknowledge only after successful Work Details open

Add a protected, idempotent endpoint such as `POST /api/creator-works/:id/updates/read`, scoped to the authenticated Creator user and the current assignment interval. Mark only the notification IDs that were returned for that handler and work when the details view loaded. Do not mark sibling works, all dashboard items, or decisions arriving after the details request.

Clear the dot after the selected Work Details card and its update/history content have loaded successfully. Keep the dot if loading fails, the open is superseded by navigation, or the work is no longer assigned to that handler. Guard late responses with the existing selected-work/request token so a slow open cannot clear a newer cue incorrectly. Revalidate the current interval on acknowledgement.

### 4. Show the Founder's pending count on the tab

Add a lightweight Admin-only pending-count read, preferably as part of an existing queue summary response. Count actionable pending request IDs across `PRICE`, `AD_RIGHTS` and `PAYMENT` using the same filters as each review panel. Count requests, not distinct works. Include eligible legacy/imported pending requests exactly as the existing queue does.

Render a compact red numeric badge on **Founder Decision Dashboard** (for example `5`). Refresh it on initial Admin page load and after a decision succeeds. A visit to the tab must never acknowledge or hide this count. Use a stale-response/request counter so an older count response cannot overwrite a newer one.

If the count is zero, hide the badge. Use an accessible label such as "5 Founder approvals waiting". Avoid reloading all queue pages only to compute the tab badge.

## Implementation sequence (planned, now complete)

1. Add migration 072 for recipient-specific update cues, write-boundary triggers/helpers, one-way `seen_at` acknowledgement, privileges, indexes and service-role RPCs for list/ack operations.
2. Add backend service/API support for batched per-work unread flags and idempotent acknowledge with exact current-handler and assignment-interval checks.
3. Add the Admin-only pending-request count across all three approval kinds.
4. Add the red dot to Work List rows and numeric badge to the Founder Dashboard tab. Clear only after a successful selected-work open; refresh the Founder count after decisions.
5. Add focused database and frontend regression coverage, then apply the migration and verify role boundaries and count/unread behavior before deployment.

## Implementation status and rollout

- Migrations 072-076 are applied in GLASAFE. Migrations 075-076 install offer, team acceptance, Approach, Execution confirmation/contract, payable submission/invoice, payment-paid, assignment and AD Rights invoice update triggers. Founder counter outcomes use one decision cue and do not duplicate Founder offer-row or payable outcome notices. No existing workflow or notification rows were backfilled.
- The Work List batch response includes unread state and exact notification IDs for the current handler assignment. The protected acknowledgement endpoint rechecks the active assignment interval and marks only the submitted IDs after successful Work Details rendering.
- The Admin-only pending-count endpoint sums exact pending PRICE, AD_RIGHTS and PAYMENT requests. The badge refreshes after queue decisions and remains visible while the dashboard is open.
- Assignment options use a compact profile/account projection and preload creator names in the background. The assignment dropdown has no manual “Load 50 more creators” control.
- Focused frontend, API access and count-service checks pass. SQL role postflight confirms both notification RPCs are inaccessible to `anon` and `authenticated` and executable by `service_role`. Application changes remain local; no deployment or business-record mutation was performed.

## Acceptance checks

- Every covered meaningful update from another employee creates one unread cue for the active assigned handler; no local draft, failed write, request submission by that handler, or safe-zone offer creates one.
- Two updates on one work show one dot. Another work has no dot.
- The handler's successful open clears only that work's updates for the current assignment interval. Failed, stale or superseded opens do not clear anything.
- Reassignment invalidates the previous interval's dot; a later reassignment back does not resurrect it.
- A second authorized user cannot clear the assigned handler's cue. Founder-only users cannot acknowledge handler cues through the new API.
- Founder tab badge equals pending price + AD Rights + payment requests, including more than one request for a work and results beyond the first 50 rows.
- Opening the Founder tab does not lower the badge. Approve, reject or counter decrements it after the updated queue state loads.
- Pending Founder requests remain visible in the existing queue; badges do not replace approval rows or work status.
- Work List adds no per-row HTTP calls and no full decision-history fetch. Existing role checks and assignment isolation remain enforced.

## Behavior decisions confirmed during implementation

"Open" means Work Details loaded the selected work successfully. Only the current assigned handler receives the cue, and only persisted meaningful updates by another employee are included. Workflow triggers use normalized action boundaries and suppress duplicate Founder counter cues when a decision and offer row are written together.

## Rollout

Migrations 072-076 and the local endpoint/UI changes are implemented. Deployment and browser acceptance remain open. No business records were modified by this rollout.

## Work List action-queue extension (2026-12-26)

Implemented locally over the existing recipient-scoped update notification path. The Work List classifies Founder decisions as quotation, AD Rights, or payment updates and adds quick filters, pending-action counts, row-level unread dots, action indicators, full-directory queue ordering, and a 60-second refresh while visible. Category button counts represent pending action items and remain until their actions complete, regardless of read state. A successful Work Details open clears only the exact returned unread notification IDs; read acknowledgement does not decrement the queue count or remove a still-actionable item from its category. The original search, status, date, team, assignee, and amount filters compose with each quick filter.

Action membership follows the required next team step. A PRICE decision is active while the Team response is pending; a rejection remains until a newer PRICE request. Each approved PAYMENT request remains active until its payable is paid; a rejected payable remains until a newer payable is created. An approved AD_RIGHTS purchase remains active until a payable installment is created for that purchase; a rejected purchase remains until a newer purchase. Each installment is evaluated independently, so one paid installment does not clear another approved unpaid installment on the same work. These rules were covered by focused service tests for independent installments, read state, rejection/correction, and completed actions. `node --check` and `git diff --check` pass. The combined core/frontend run completed 185 tests: 169 passed, 10 unrelated existing frontend failures, 6 skipped. No database, deployment, push, or external-system changes.

Follow-up from the 2026-12-26 screenshot review: an unassigned Founder counter has no current handler interval, so the recipient-scoped notification table correctly has no unread recipient row. The frontend recognizes the persisted `founder_decision_type=founder_offer` plus approved/pending-team-response state from each already-loaded work row. It appears in Quotation Update with a countered/respond action indicator; the category button count is one, while no row unread dot exists until a handler is assigned. This is a client-side projection from fields already returned by the Work List endpoint; it adds no RPC or database operation.

The same review found the service projection selecting nonexistent `creator_approval_decisions.decided_at`; the schema column is `recorded_at`. The local service now selects `recorded_at`. Migration 081 replaces the assignment notification trigger so a newly assigned handler receives an unread receipt for the still-pending Founder counter, keyed to that new assignment interval. It was applied to GLASAFE on 2026-12-26. The counter becomes unread only after the work is assigned; application code still needs deployment for the Work List projection fix.

## Live Work List updates (2026-12-27)

The 60-second Work List refresh is replaced locally by an authenticated SSE connection. A shared server-side Supabase Realtime subscription listens only for inserts into `creator_work_update_notifications` and forwards the work ID only to the notification recipient's active SSE connections. The browser refreshes the directory on an update and after stream reconnect, so notifications created during a disconnect are picked up by the normal directory read. Migration `090_creator_work_updates_realtime.sql` adds the table to `supabase_realtime`; it was applied to GLASAFE as migration `creator_work_updates_realtime` (`20261227161142`) on 2026-12-27. The app changes remain local and undeployed.

The Work List's Payment Pending filter projects works with an outstanding accepted-work balance, approved AD Rights awaiting their first installment, or approved unpaid installments. It keeps unassigned works visible, shows a per-work count, and offers direct Mark Paid actions for approved installments. Other pending work opens Work Details for invoice, installment creation, or Founder approval. Its batched page read also supports the earlier Payment Approval Update projection; marking an installment paid refreshes the loaded Work List. Invoice view routes return inline signed Storage URLs for browser-supported document types.

AD Rights Approval Update projects approved rights purchases that do not yet have a payable installment, including unassigned works. Each purchase leaves that queue when its first installment is created.

## Work List update selector consolidation (2026-12-28)

The separate All Works, Quotation Update, AD Rights Approval Update, and Payment Pending buttons are replaced by the existing status selector. Founder Responded groups quotation and AD Rights actions and displays their combined count; the status line shows each category count when selected. Payment Pending shows its work count and retains direct Mark Paid actions for approved installments. Existing SSE delivery, unread dots, and acknowledgement behavior are unchanged.

Work List status dropdown counts are computed from the loaded directory rows. Every work-status option, including Awaiting Founder and Overdue, displays the count matching its filter; counts advance as directory pages load.
