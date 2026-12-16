import { expect, test } from "@playwright/test";
import { mockUiApis } from "./helpers/mockUiApis";

const ORG = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Test Fleet",
  plan: "pilot",
  limits: { api: true, requestsPerMinute: 60, requestsPerDay: 50_000, pointsPerDay: 2_000_000, maxLookbackMs: 86_400_000 },
  keys: [],
};

test("API keys: the example shown with a new key has the full address, so it can be pasted into a terminal", async ({ page, baseURL }) => {
  await mockUiApis(page, { auth: true });
  await page.route("**/api/orgs/mine", (r) => r.fulfill({ json: { orgs: [ORG] } }));
  await page.route("**/api/orgs/*/usage*", (r) => r.fulfill({ json: { from: "2026-12-01", to: "2026-12-16", total: 0, rows: [] } }));
  await page.route("**/api/orgs/*/keys", (r) => r.fulfill({ status: 201, json: { key: "gk_example_not-a-real-key" } }));

  await page.goto("/account/api");
  await page.getByRole("button", { name: "Create key" }).click();

  await expect(page.getByText("This key is shown once")).toBeVisible();
  await expect(page.locator("pre")).toContainText(`${baseURL}/api/v1/data/space-weather/latest`);
});
