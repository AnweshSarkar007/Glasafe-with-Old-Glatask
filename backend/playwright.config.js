
const { defineConfig } = require("@playwright/test");
const path = require("node:path");

const baseURL =
  process.env.PLAYWRIGHT_BASE_URL ||
  "http://localhost:5000";

module.exports = defineConfig({
  testDir: "./test/playwright",
  testMatch: "**/*.spec.js",

  timeout: 60_000,

  fullyParallel: false,
  workers: 1,

  retries: 1,

  reporter: [
    ["list"],
    ["html", { open: "never" }]
  ],

  use: {
    baseURL,

    browserName: "chromium",

    headless: true,

    screenshot: "only-on-failure",
    video: "retain-on-failure",
    trace: "retain-on-failure",

    actionTimeout: 15_000,
    navigationTimeout: 30_000
  },

  webServer: {
    command: "node server.js",
    url: baseURL,
    reuseExistingServer: true,
    timeout: 120_000
  },

  projects: [
    {
      name: "setup",
      testMatch: "**/auth.setup.js"
    },
    {
      name: "chromium",
      dependencies: ["setup"],

      use: {
        storageState: path.join(
          __dirname,
          "playwright/.auth/user.json"
        )
      }
    }
  ]
});
