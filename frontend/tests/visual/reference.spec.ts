import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";

const states = [
  "entry",
  "funding",
  "setup",
  "dashboard",
  "pending",
  "verification",
  "unknown",
  "failed",
  "stale",
  "read-only",
];

async function open(page: Page, scheme: "light" | "dark", state: string) {
  await page.emulateMedia({ colorScheme: scheme });
  await page.goto(`/reference.html?state=${state}`);
  await expect(page.getByLabel("Preview state", { exact: true })).toHaveValue(
    state,
  );
  await expect(page.locator("html")).toHaveClass(
    scheme === "dark" ? "dark" : "",
  );
}

async function checkAccessibility(page: Page) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(
    violations.map(({ id, nodes }) => [
      id,
      nodes.map((node) => [node.target, node.failureSummary]),
    ]),
  ).toEqual([]);
}

for (const scheme of ["light", "dark"] as const) {
  const suffix = scheme === "dark" ? "-dark" : "";
  for (const state of states) {
    test(`${scheme} ${state}`, async ({ page }) => {
      await open(page, scheme, state);
      await expect(page).toHaveScreenshot(`v2-${state}${suffix}.png`, {
        fullPage: true,
      });
      await checkAccessibility(page);
    });
  }

  test(`${scheme} send and keyboard focus`, async ({ page }) => {
    await open(page, scheme, "dashboard");
    const trigger = page.getByRole("button", { name: "Send", exact: true });
    await trigger.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveScreenshot(`v2-send${suffix}.png`);
    await checkAccessibility(page);
    await page.keyboard.press("Tab");
    await expect(dialog.locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
  });
}
