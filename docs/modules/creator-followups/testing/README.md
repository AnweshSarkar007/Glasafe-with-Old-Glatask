# Creator testing

Run commands from backend/. The [repository test guide](../../../operations/TESTING.md) lists normal Node and browser commands.

- Automated Creator tests are files in backend/test/ ending in .test.js and run through npm test.
- node test/test-work-ui.js and node test/test-founder-ui.js use jsdom with mocked responses and do not connect to Supabase.
- node test/test-reports.js and node test/test-workspace-save.js write synthetic data to live Supabase. They are outside npm test and need explicit task scope.
- Browser tests that write data need approved synthetic records. Keep authenticated browser state private and follow the active Ralph job instructions.

Historical test scenarios and matrices are under docs/archive/creator-followups/. Their results may be superseded.
