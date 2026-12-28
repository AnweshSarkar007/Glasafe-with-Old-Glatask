const { test, expect } = require("@playwright/test");

test("authenticated Creator work list and read-only work details load", async ({ page }) => {
  const pageErrors = [];
  const failedApiResponses = [];
  const apiErrorMessages = [];
  const writeRequests = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("request", request => {
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) {
      writeRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });
  page.on("response", response => {
    if (response.url().includes("/api/") && response.status() >= 400) {
      failedApiResponses.push(`${response.status()} ${new URL(response.url()).pathname}${new URL(response.url()).search}`);
      void response.json().then(body => {
        if (body?.error) apiErrorMessages.push(String(body.error).slice(0, 200));
      }).catch(() => {});
    }
  });

  const response = await page.goto("/influencer-followup.html");
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(/\/influencer-followup\.html$/);
  await expect(page.getByRole("tab", { name: "Work List" })).toBeVisible();
  await expect(page.locator("#creatorWorkListStatus")).not.toBeEmpty({ timeout: 30_000 });
  await expect(page.locator("#creatorWorkListStatus")).not.toContainText("Loading work list", { timeout: 30_000 });

  const assignedWork = page.locator("#creatorWorkListBody tr[data-creator-work-row]").filter({
    has: page.getByRole("button", { name: "View details" }),
    hasNot: page.locator(".creator-work-update-dot")
  }).first();
 await expect(
  assignedWork,
  `Work List status: ${await page.locator("#creatorWorkListStatus").innerText()}`
).toBeVisible();
  const viewDetails = assignedWork.getByRole("button", { name: "View details" });
  await viewDetails.click();

  const details = page.locator("#creatorHistoryDialog");
  await expect(details).toBeVisible();
  await expect(details.locator(".creator-metrics-summary")).toBeVisible();
  await expect(details.locator(".creator-work-negotiation-history").filter({ hasText: "Negotiation" }).first()).toBeVisible();
  await expect(details.locator("[data-work-stage='execution']")).toBeVisible();
  await expect(details.locator("[data-creator-payables='true']")).toBeVisible();

  await details.getByRole("button", { name: "Open Approach stage" }).click();
  const approach = page.locator("#approachDialog");
  await expect(approach).toBeVisible();
  await expect(approach.locator(".creator-metrics-summary")).toBeVisible();
  await expect(approach.locator("#saveApproachBtn")).toBeDisabled();
  await page.getByRole("button", { name: "Close Approach form" }).click();

  await details.getByRole("button", { name: "Open Negotiation stage" }).click();
  const negotiation = details.locator("details[data-lazy-work-section='Negotiation']");
  await expect(negotiation).toBeVisible();
  await expect(details.getByText("Negotiation details", { exact: true })).toBeVisible();

  const founderDashboard = page.getByRole("tab", { name: /Founder Decision Dashboard/ });
  await expect(founderDashboard).toBeVisible();
  await page.getByRole("button", { name: "Close influencer history" }).click();
  await founderDashboard.click();
  const founderPanel = page.locator("#newCreatorDashboardPanel");
  await expect(founderPanel).toBeVisible();
  await expect(founderPanel.locator("#founderDecisionQueueStatus")).not.toBeEmpty({ timeout: 30_000 });
  await expect(founderPanel.locator("#founderPriceApprovalTable")).toBeVisible();
  await expect(founderPanel.locator("#founderAdRightsApprovalTable")).toBeVisible();
  await expect(founderPanel.locator("#founderPayableApprovalTable")).toBeVisible();

  const evidenceDir = require("node:path").resolve(__dirname, "../../../.ralph/job-20261226-121122-111/evidence");
  require("node:fs").mkdirSync(evidenceDir, { recursive: true });
  await page.screenshot({ path: require("node:path").join(evidenceDir, "authenticated-work-details.png"), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(failedApiResponses, apiErrorMessages.join("; ")).toEqual([]);
  expect(writeRequests).toEqual([]);
});
