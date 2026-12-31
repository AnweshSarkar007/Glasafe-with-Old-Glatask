# Creator workflows and access

## Workflow maps

Read each line as a transition. D numbers refer to 20. These are proposed flows pending those decisions.

```text
Brief → select creator/account + handler → Approach
  → freeze quotation → negotiate → both agree → Execution
  → dispatch snapshot → individual content delivery
  → all delivered → work finished
```

```text
New offer → internal decision required?
  within limit → handler or voluntary Founder review
  over limit → pending Founder request
    withdraw → revise with new offer → request again
    counter → handler records creator response
    reject → preserve reason and end deal
    approve → wait for creator on same terms
Creator agrees first → wait for internal decision
Both agree on same offer → freeze agreed terms
```

```text
Execution confirmed -> invoice and payable can be prepared; content delivery and payment proceed independently
  -> Founder approval -> Authorized for payment
  -> Founder marks each installment paid -> balance-derived Partially Paid or Fully Paid
Content completion requires every video delivered and revisions closed; it does not gate payment
Content complete + zero balance -> eligible for work closure
Eligible work -> rights request -> Founder decision
  reject -> immutable history
  approve -> lock -> invoice upload [no separate AD Rights payment event, D10]
```

Creator relationship derives from all assignments. Unassignment ends one assignment interval. Another creator starts a fresh deal. Handler reassignment changes responsibility only. Manual follow-ups move independently between open, rescheduled, completed and reopened. Cancellation stops active actions and preserves history. See 05 for guards and 06 for access.

## Status transitions

Store independent facts. Project the current action in Work List. Payment may reach zero before all required content is delivered (D6/A17); content and settlement remain independent. Record status transition time server-side. Re-saving unrelated fields must not reset age. Historical status-entry time stays unknown when it cannot be reconstructed.

| Display | Entry | Next action |
|---|---|---|
| Not started | Brief without creator | Assign |
| Approach pending | Creator assigned | Save draft or submit quote |
| Approach completed | Opening frozen | Start negotiation |
| Negotiation ongoing | Round started, no decision outstanding | Add offer or submit |
| Awaiting Founder approval | Open quote request | Decide or withdraw |
| Awaiting creator response | Active internal offer | Record confirmation, refusal or counter |
| Negotiation accepted | Matching approvals | Open Execution |
| Negotiation rejected | Final rejection | History only, new deal required |
| Execution pending | Execution draft started | Save minimum fields |
| Content pending | Execution saved, outstanding units | Record delivery and feedback; payment can proceed independently |
| Invoice pending | Content delivered, no invoice | Attach documents; payment can also occur before delivery |
| Payment pending | Invoice saved and balance remains | Founder reviews payment request |
| Authorized for payment | Founder approved the invoice and amount | Founder alone can select Mark Paid |
| Payment completed | Founder marked paid and outstanding balance is zero | Content status may still be pending; lock payment settlement |
| On hold | Explicit hold on active work | Resume from underlying facts |
| Cancelled | Explicit cancellation | Archived history only |

When all units arrive, show content finished and outstanding financial action. When both finish, show Payment completed and lock base edits. Subsequent rights have separate records. Holds and cancellation override normal actions. Reject stale writes to inactive assignments. Keep manual remarks independent per D9. Use IST day boundaries and explicit unknown dates.

## Permissions

Proposed matrix under D1 and D8. Validate signed-in active staff, derive actor from session, reload capabilities and enforce trusted origin for every mutation. Keep page gate, guard API and disable unavailable UI actions consistently.

| Action | View | Edit | Admin acting as Founder |
|---|---|---|---|
| All profiles, history, prices, documents, exports | Yes | Yes | Yes |
| Create/edit brief, profile, assignment, manual item | No | Yes | Yes |
| Commercial stages, upload, withdraw own pending quote | No | Current handler | Yes subject to locks |
| Request renewal | No | Yes including past handler | Yes |
| Founder queue and decisions | No | No | Yes, including an Admin's own request as confirmed in D1 |
| Record a payment | No | No | Founder only after approval; D6 allows partial and final amounts before or after delivery |
| Rewrite closed history or replace locked evidence | No | No | No |

Team price acceptance is distinct from approving one's own escalated request. Never grant Edit automatically to a stage-only legacy user without a reviewed mapping. Show the before/after access list for manual reconciliation. Disable inactive actors, retain their attribution. Use a warning with text for active obligations owned by inactive staff.
