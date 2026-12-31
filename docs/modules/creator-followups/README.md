# Creator follow-ups

This index routes to maintained Creator workflow documentation. Use [AGENTS.md](../../../AGENTS.md) for shared project instructions and [the engineering guide](../../architecture/ENGINEERING.md) for repository architecture, commands, rollout boundaries, and browser acceptance rules. The active Creator quotation release gates live in the current Ralph job state.

## Business rules

- [Requirements](business/REQUIREMENTS.md)
- [Frontend specification](business/FRONTEND-SPECIFICATION.md)
- [Calculations](business/CALCULATIONS.md) and [reporting](business/REPORTING.md)
- [Attachments](business/ATTACHMENTS.md)
- [Quotation upgrade](business/QUOTATION-UPGRADE.md)
- [Historical import](business/HISTORICAL-IMPORT.md)

## Workflow

- [Workflow maps, status transitions, and permissions](workflow/WORKFLOW-AND-ACCESS.md)
- [Notifications and update cues](workflow/NOTIFICATIONS.md)
- [Edge cases](workflow/EDGE-CASES.md)

## Architecture and rollout

- [Data dictionary](architecture/DATA-DICTIONARY.md)
- [Database architecture](architecture/DATABASE-ARCHITECTURE.md)
- [API contracts](architecture/API-CONTRACTS.md)
- [Pre-reset data transfer audit](architecture/DATA-TRANSFER-MAP.md)
- [Rollout and rollback](migration/ROLLOUT-AND-ROLLBACK.md)

## Decisions and tests

- [Decision log](history/DECISION-LOG.md)
- [Testing guidance](./README.md)
- Reusable tests are under backend/test/. Job-specific acceptance evidence is recorded with the active Ralph job.

Superseded plans and dated status snapshots are kept in the [Creator archive](../../archive/creator-followups/). Read them as historical context. Current behavior belongs in the focused documents and engineering guide.
