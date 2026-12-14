import { expect, test, type Page } from "@playwright/test";

const recipient = `0x${"b".repeat(64)}`;
const retry = (page: Page) =>
  page.getByRole("button", { name: "Recheck original operation" });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

async function submit(page: Page, action: "Send" | "Request") {
  await expect(page.getByTestId("balance")).toHaveText("100");
  await button(page, action).click();
  await page.getByLabel("Recipient address").fill(recipient);
  await page.getByLabel("Amount").fill("7");
  await button(
    page,
    action === "Send" ? "Send credits" : "Create request",
  ).click();
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(colorScheme, () => {
    test.use({ colorScheme });
    test("Escape moves focus from progress to recovery when the outcome becomes unknown", async ({
      page,
    }) => {
      await page.goto("/?pending");
      await submit(page, "Send");
      await expect(page.getByText("Sending your credits…")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(
        page.getByText("Checking your saved operation…"),
      ).toBeFocused();
      await expect(button(page, "Request")).toBeDisabled();
      await page.evaluate(() =>
        window.dispatchEvent(new Event("finish-payment")),
      );
      await expect(retry(page)).toBeFocused();
    });
    for (const action of ["Send", "Request"] as const) {
      test(`${action} stays locked and identifiable after Escape and reload`, async ({
        page,
      }) => {
        await page.goto("/");
        await submit(page, action);
        const dialog = page.getByRole("dialog");
        await expect(retry(page)).toBeVisible();
        await expect(page.getByLabel("Recipient address")).toBeDisabled();
        await expect(page.getByLabel("Amount")).toBeDisabled();
        await expect(
          dialog.getByText(action === "Send" ? "Request" : "Send", {
            exact: true,
          }),
        ).toBeDisabled();
        await page.keyboard.press("Escape");
        await expect(retry(page)).toBeFocused();
        for (const reload of [false, true]) {
          if (reload) await page.reload();
          await expect(retry(page)).toBeEnabled();
          await expect(page.getByText(`${action} 7 credits`)).toBeVisible();
          await expect(
            page.getByText(recipient, { exact: true }),
          ).toBeVisible();
          await expect(button(page, "Send")).toBeDisabled();
          await expect(button(page, "Request")).toBeDisabled();
        }
      });
    }

    for (const action of ["approve", "decline"]) {
      test(`${action} shows saved details without the original row`, async ({
        page,
      }) => {
        await page.addInitScript(
          ({ action, recipient }) => {
            localStorage.setItem(
              "visual-session",
              JSON.stringify({
                ready: true,
                intent: {
                  action,
                  recipient,
                  amount: "20",
                  id: "old",
                  operation: "saved",
                },
                journal: { saved: { confirmed: true } },
              }),
            );
          },
          { action, recipient },
        );
        await page.goto("/");
        await expect(
          page.getByText("No payments or requests yet."),
        ).toBeVisible();
        await expect(
          page.getByText(
            new RegExp(`${action} the request for 20 credits from`, "i"),
          ),
        ).toBeVisible();
        await expect(page.getByText(recipient, { exact: true })).toBeVisible();
        await expect(retry(page)).toBeEnabled();
        await expect(button(page, "Dismiss failed operation")).toHaveCount(0);
      });
    }

    test("verified send survives a failed read and balance refresh", async ({
      page,
    }) => {
      await page.goto("/?confirmed");
      await submit(page, "Send");
      const result = page
        .getByRole("status")
        .filter({ hasText: "Payment confirmed: 7 credits." });
      await expect(result).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page.getByText("Balance may be out of date")).toBeVisible();
      await expect(result).toBeVisible();
      await expect(page.getByTestId("balance")).toHaveText("100");
      await page.evaluate(() => localStorage.setItem("available", "yes"));
      await button(page, "Refresh").click();
      await expect(page.getByTestId("balance")).toHaveText("93");
      await expect(page.getByText("Balance may be out of date")).toHaveCount(0);
    });

    test("landscape and enlarged text keep long errors and controls reachable", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.goto("/");
      await page.addStyleTag({ content: "html {font-size: 150%}" });
      await submit(page, "Send");
      await expect(retry(page)).toBeVisible();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeInViewport({ ratio: 1 });
      expect(
        await dialog.evaluate(
          (el) =>
            el.scrollWidth <= el.clientWidth &&
            el.scrollHeight > el.clientHeight,
        ),
      ).toBe(true);
      await retry(page).focus();
      await expect(retry(page)).toBeInViewport({ ratio: 1 });
      await page.keyboard.press("Escape");
      await expect(retry(page)).toBeFocused();
    });

    test("an enabled link immediately returns to full opacity", async ({
      page,
    }) => {
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.goto("/reference.html?state=dashboard");
      const opacity = await button(page, "Load more contacts").evaluate(
        (link: HTMLButtonElement) => {
          link.disabled = true;
          const disabled = getComputedStyle(link).opacity;
          link.disabled = false;
          return [disabled, getComputedStyle(link).opacity];
        },
      );
      expect(opacity).toEqual(["0.5", "1"]);
    });
  });
}
