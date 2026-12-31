# Agent workflow

Read `docs/architecture/ENGINEERING.md` first. It is the detailed project guide and records deployment invariants. For substantial work, read `docs/README.md`, then consult the project architect for cross-module design or routing. Check the roster below and use a specialist when its trigger fits.

## Project invariants

- The single Render service starts with `node server.js` from `backend/`; deploy configuration lives in the Render dashboard.
- A push to `origin/main` triggers deployment. Agents may prepare and commit local changes, but pushing is always an explicit human decision.
- Verify service availability before treating the documented Render hostname as live.
- SQL files in `backend/sql/` are manually applied in Supabase. A repository edit does not change the live database. The owner has authorized Codex to apply migrations necessary for an explicitly requested implementation: verify the intended GLASAFE project and migration order, review the exact SQL, apply only the required migration, then record application status. Do not apply unrelated SQL or perform other live-system changes without task-specific authorization.
- Live Supabase harnesses and backfills are side-effecting; use only when explicitly requested. See `docs/architecture/ENGINEERING.md` for safe versus live harnesses.
- Preserve the existing single Express service and inline-per-page frontend structure unless a concrete, authorized task requires a change.

## Routing

- Project architect: boundaries, cross-module changes, design choices, task routing, roster ownership.
- Project brain: project purpose, workflows, and verified implementation knowledge.
- Supabase schema and RPC specialist: specified Postgres/Supabase schema, RPC, and manually applied SQL work; migration ordering and compatibility review. For an explicitly requested implementation, the owner authorizes applying only the required reviewed migration to GLASAFE after confirming the target and order. This does not authorize unrelated SQL, billing changes, deployment, or other live-system changes.
- For other work, use the primary agent or architect. Do not add a permanent role for one-off tasks. When recurring or high-consequence work has an independent scope and reusable expertise, check for overlap, create a focused role in each active runtime, and update this router/roster. This authorizes project agent-definition and routing edits only; it does not expand tool, network, or external-side-effect authorization.

Project specialist definitions live in `.agents/agents/`. Keep their routing and triggers aligned with this file.

## Verification and documentation

Use the cheapest relevant checks; do not run the full test suite unless requested. Never run live-DB scripts as routine verification. At the end of every substantial task, the working agent reviews `docs/README.md` and decides whether verified knowledge, unresolved product intent, feature/data/architecture/API docs, routing, or the roster needs a focused update. Record useful verified lessons, flag unclear intent, and surface repeated friction or reliability gaps. Keep unrelated cleanup or refactors as follow-up opportunities. This is a task-completion step, not a background process. After non-trivial work, append a dated entry to `docs/WORKLOG.md` using the protocol in `docs/architecture/ENGINEERING.md`.
