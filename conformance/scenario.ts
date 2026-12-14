import { expect, type Page } from "@playwright/test";

/** Test-only contract. Production signing and reads stay in each implementation. */
export type User = "a" | "b";
export interface ScenarioDriver {
  start(user: User): Promise<void>;
  payment(
    user: User,
    action: "Send" | "Request",
    amount: string,
  ): Promise<void>;
  resolve(payer: User, action: "Approve" | "Decline"): Promise<void>;
  expectState(
    user: User,
    balance: string,
    activityCount: number,
  ): Promise<void>;
  reload(user: User): Promise<void>;
  externalTransfer(): Promise<void>;
  reset(user: User): Promise<void>;
}

/** Two independent users, real transactions, and no generated contacts or activity. */
export async function canonicalScenario(
  pages: Record<User, Page>,
  driver: ScenarioDriver,
) {
  await driver.start("a");
  await driver.start("b");
  const owner = async (page: Page) => {
    const label = await page
      .getByRole("button", { name: /^Copy address:/ })
      .getAttribute("aria-label");
    if (!label) throw new Error("Missing wallet address");
    return label.split(" ")[2]!;
  };
  const addresses = { a: await owner(pages.a), b: await owner(pages.b) };
  expect(addresses.a).not.toBe(addresses.b);
  const ids = new Map<string, string>();
  const rows: { creator: User; amount: number; state: string }[] = [];
  async function check(user: User, balance: string) {
    await driver.expectState(user, balance, rows.length);
    const activity = pages[user].getByTestId("activity-row");
    for (const [index, { creator, amount, state }] of rows.entries()) {
      const row = activity.nth(index);
      const peer = addresses[user === "a" ? "b" : "a"];
      const button = row.getByRole("button");
      await expect(button).toHaveAttribute("title", peer);
      const name = await button.innerText();
      const value = `${amount} credits`;
      const sentence =
        state === "Completed"
          ? user === creator
            ? `You sent ${name} ${value}`
            : `You received ${value} from ${name}`
          : user === creator
            ? `You requested ${value} from ${name}`
            : `${name} requested ${value} from you`;
      await expect(row.locator("p")).toHaveText(sentence);
      await expect(row.getByText(state, { exact: true })).toBeVisible();
      const id = await row.getAttribute("data-entry-id");
      if (!id) throw new Error("Missing activity ID");
      const key = `${user}:${amount}`;
      if (!ids.has(key)) {
        expect(
          [...ids.entries()]
            .filter(([k]) => k.startsWith(`${user}:`))
            .map(([, v]) => v),
        ).not.toContain(id);
        ids.set(key, id);
      }
      expect(id).toBe(ids.get(key));
    }
  }
  async function both(a: string, b: string) {
    await check("a", a);
    await check("b", b);
  }
  await both("100", "100");
  await driver.payment("a", "Send", "7");
  rows.unshift({ creator: "a", amount: 7, state: "Completed" });
  await both("93", "107");
  await driver.payment("b", "Request", "20");
  rows.unshift({ creator: "b", amount: 20, state: "Pending" });
  await both("93", "107");
  await driver.resolve("a", "Approve");
  rows[0]!.state = "Paid";
  await both("73", "127");
  await driver.payment("b", "Request", "5");
  rows.unshift({ creator: "b", amount: 5, state: "Pending" });
  await both("73", "127");
  await driver.resolve("a", "Decline");
  rows[0]!.state = "Declined";
  await both("73", "127");
  await driver.payment("a", "Request", "9");
  rows.unshift({ creator: "a", amount: 9, state: "Pending" });
  await both("73", "127");
  await driver.resolve("b", "Approve");
  rows[0]!.state = "Paid";
  await both("82", "118");
  await driver.reload("a");
  await check("a", "82");
  await driver.externalTransfer();
  await both("85", "115");
  await driver.reload("b");
  await check("b", "115");
  await driver.reset("a");
}
