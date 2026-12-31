# Testing guide

Run Node tests from backend/. npm test runs node --test test/*.test.js. Use focused test files for focused changes. The manual jsdom harnesses node test/test-work-ui.js and node test/test-founder-ui.js stub network responses and do not connect to Supabase.

The configured browser suite is npm.cmd run test:browser -- --project=chromium. Authenticated state is private. Follow the active job instructions before running browser flows that can write data.

node test/test-reports.js and node test/test-workspace-save.js write synthetic data to live Supabase. They are outside npm test and require explicit task scope. Operational scripts that write data also require task-specific authorization. Never use live database scripts as routine verification.

See the [engineering guide](../architecture/ENGINEERING.md) for the full command catalog, harness safety, and browser setup.
