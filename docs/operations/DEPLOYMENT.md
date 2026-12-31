# Deployment and live system boundaries

The production service is configured in the Render dashboard. It starts with node server.js from backend/. A push to origin/main triggers deployment, so a push requires an explicit owner request. Verify service availability before claiming the documented host is live.

The application uses one Express service with frontend/ as a sibling. Keep backend/server.js, backend/package.json, and the frontend sibling relationship in place. Page filenames and API paths are wired into server routes and external jobs.

SQL in backend/sql/ is applied manually to the intended GLASAFE Supabase project. A repository change does not alter live state. For explicitly requested implementation work, verify project identity and migration order, review exact SQL, apply only the required migration, then record application status and postflight results. Live harnesses and backfills are side-effecting and need task-specific scope.

See [AGENTS.md](../../AGENTS.md) for project authorization boundaries and the [engineering guide](../architecture/ENGINEERING.md) for service configuration and environment variables.
