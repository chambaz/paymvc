import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { Address, Contract, nativeToScVal } from "@stellar/stellar-sdk";
import { parseDeployment, deploymentKey } from "../../src/chain/config";
import {
  accountFor,
  newSession,
  operationId,
  type Session,
} from "../../src/chain/session";
import { payments, readDashboard } from "../../src/chain/payments";
import { RevertedTransaction, transact } from "../../src/chain/transactions";
import {
  canonicalScenario,
  type User,
} from "../../../../../conformance/scenario";
import { recordEvidence, type Viewport } from "../../scripts/evidence";

const live = process.env.LIVE === "1";
async function config() {
  return parseDeployment(
    JSON.parse(
      await readFile(
        live && process.env.LOCAL !== "1"
          ? "public/deployment.json"
          : "public/local.json",
        "utf8",
      ),
    ),
  );
}
async function create(page: Page) {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Create demo wallet", exact: true })
    .click();
  const visitor = await page.getByTestId("funding-address").innerText();
  const c = await config();
  const response = await fetch(`${c.faucetUrl}?addr=${visitor}`);
  expect(response.ok).toBe(true);
  return visitor;
}
async function start(page: Page) {
  const visitor = await create(page);
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  return visitor;
}
async function payment(
  page: Page,
  action: "Send" | "Request",
  contact: string,
  amount: string,
) {
  await page.getByRole("button", { name: action, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Recipient address", { exact: true }).fill(contact);
  await dialog.getByLabel("Amount", { exact: true }).fill(amount);
  await dialog
    .getByRole("button", {
      name: action === "Send" ? "Send credits" : "Create request",
      exact: true,
    })
    .click();
  await expect(dialog).not.toBeVisible();
}
test("canonical independent-user scenario, external transfer, reload, and reset", async ({
  browser,
  viewport,
}, testInfo) => {
  const contexts = {
    a: await browser.newContext({ viewport }),
    b: await browser.newContext({ viewport }),
  };
  const pages = {
    a: await contexts.a.newPage(),
    b: await contexts.b.newPage(),
  };
  const owners = {} as Record<User, string>;
  const refresh = async (user: User) => {
    await pages[user]
      .getByRole("button", { name: "Refresh", exact: true })
      .click();
  };
  let failure: unknown;
  try {
    await canonicalScenario(pages, {
      start: async (user) => {
        owners[user] = await start(pages[user]);
      },
      payment: async (user, action, amount) => {
        await refresh(user);
        await payment(
          pages[user],
          action,
          owners[user === "a" ? "b" : "a"],
          amount,
        );
        if (action === "Request")
          await expect(
            pages[user].getByRole("button", { name: "Approve", exact: true }),
          ).toHaveCount(0);
      },
      resolve: async (user, action) => {
        await refresh(user);
        await pages[user]
          .getByRole("button", { name: action, exact: true })
          .click();
        await expect(
          pages[user].getByRole("button", { name: action, exact: true }),
        ).toHaveCount(0);
      },
      expectState: async (user, balance, count) => {
        if (live)
          console.log(
            `Checking user ${user}: ${balance} credits, ${count} records`,
          );
        await refresh(user);
        await expect(pages[user].getByTestId("balance")).toHaveText(balance);
        await expect(pages[user].getByTestId("activity-row")).toHaveCount(
          count,
        );
      },
      reload: async (user) => {
        await pages[user].reload();
      },
      externalTransfer: async () => {
        const c = await config();
        const s: Session = await pages.b.evaluate(
          (key) => JSON.parse(localStorage.getItem(key)!),
          deploymentKey(c),
        );
        // The signed transfer is saved before broadcast, like every transaction.
        mkdirSync(".local/browser-sessions", { recursive: true, mode: 0o700 });
        await transact(
          c,
          s,
          () =>
            writeFileSync(
              `.local/browser-sessions/${owners.b}.json`,
              JSON.stringify(s),
              { mode: 0o600 },
            ),
          () => {},
          "external:test",
          async () => [
            new Contract(c.token).call(
              "transfer",
              new Address(owners.b).toScVal(),
              new Address(owners.a).toScVal(),
              nativeToScVal(3n, { type: "i128" }),
            ),
          ],
        );
      },
      reset: async (user) => {
        await pages[user]
          .getByRole("button", { name: "Reset Demo", exact: true })
          .click();
        await pages[user]
          .getByRole("button", { name: "Reset and remove wallet", exact: true })
          .click();
        await pages[user]
          .getByRole("button", { name: "Create demo wallet", exact: true })
          .click();
        await expect(pages[user].getByTestId("funding-address")).not.toHaveText(
          owners[user],
        );
      },
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await contexts.a.close();
    await contexts.b.close();
    // Both users must exist on chain before there is a run to record.
    if (live && owners.a && owners.b) {
      const run = await recordEvidence(await config(), owners, {
        viewport: testInfo.project.name as Viewport,
        failure,
      });
      if (!failure && run.result !== "passed") throw new Error(run.failure);
    }
  }
});

test("rejected submission retains signed bytes for explicit retry", async ({
  page,
}) => {
  await create(page);
  let reject = true;
  let raw: string | undefined;
  let recovered = false;
  await page.route("http://127.0.0.1:8000/rpc", async (route) => {
    const body = route.request().postDataJSON();
    if (body.method === "sendTransaction") {
      if (reject) {
        raw = body.params.transaction;
        await route.fulfill({ status: 429, body: "Busy" });
        return;
      }
      if (body.params.transaction === raw) recovered = true;
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(
    page.getByText(
      "The RPC is busy or unavailable. Progress saved. Please retry.",
      { exact: true },
    ),
  ).toBeVisible();
  reject = false;
  await page.reload();
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(recovered).toBe(true);
  await expect(page.getByTestId("activity-row")).toHaveCount(0);
});

test("a new writer recovers a landed payment after a lost receipt without sending again", async ({
  page,
  context,
  browser,
}) => {
  test.skip(live, "Runs on the local network only.");
  const other = await browser.newContext();
  const receiver = await other.newPage();
  const address = await start(receiver);
  await start(page);
  let broadcasts = 0;
  await context.route("http://127.0.0.1:8000/rpc", async (route) => {
    const { method } = route.request().postDataJSON();
    if (method === "sendTransaction") broadcasts++;
    if (broadcasts && method === "getTransaction") return route.abort();
    await route.continue();
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Recipient address").fill(address);
  await dialog.getByLabel("Amount", { exact: true }).fill("7");
  await dialog.getByRole("button", { name: "Send credits" }).click();
  await expect(dialog.getByText(/outcome is unknown/i)).toBeVisible();
  const takeover = await context.newPage();
  await takeover.goto("/");
  await expect(takeover.getByTestId("balance")).toHaveText("93");
  await expect(
    takeover.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  await page.close();
  await takeover.reload();
  await takeover
    .getByRole("button", { name: /Recheck original operation/ })
    .click();
  await expect(
    takeover.getByRole("button", { name: "Send", exact: true }),
  ).toBeEnabled();
  await receiver.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(receiver.getByTestId("balance")).toHaveText("107");
  for (const p of [takeover, receiver])
    await expect(p.getByTestId("activity-row")).toHaveCount(1);
  expect(broadcasts).toBe(1);
  await other.close();
});

test("directory pages omit self and contacts fill the recipient", async ({
  page,
}) => {
  const c = await config();
  for (let i = 0; i < 7; i++) {
    const s = newSession(c);
    const response = await fetch(
      `${c.faucetUrl}?addr=${accountFor(s).address}`,
    );
    expect(response.ok).toBe(true);
    await payments(
      c,
      s,
      () => {},
      () => {},
    ).setup();
  }
  const owner = await start(page);
  const directory = page.getByRole("region", { name: "Your contacts" });
  const contacts = directory.getByRole("button", { name: /^Send to / });
  await expect(contacts).toHaveCount(5);
  const more = directory.getByRole("button", { name: "Load more contacts" });
  const selected = await contacts.first().getAttribute("title");
  const rpc = "http://127.0.0.1:8000/rpc";
  const recipient = page.getByLabel("Recipient address", { exact: true });
  let fail = true;
  await page.route(rpc, async (route) => {
    const body = route.request().postDataJSON();
    if (
      body.method === "simulateTransaction" &&
      Buffer.from(body.params.transaction, "base64").includes("profiles")
    ) {
      if (fail) return route.abort();
      await expect(recipient).toHaveValue(selected!);
    }
    await route.continue();
  });
  await more.click();
  await expect(
    directory.getByText(/Contacts could not be refreshed/),
  ).toBeVisible();
  await expect(contacts).toHaveCount(5);
  fail = false;
  await more.click();
  await contacts.first().click();
  // The modal hides the dashboard from the accessibility tree.
  await expect
    .poll(() => page.locator('button[aria-label^="Send to "]').count())
    .toBeGreaterThan(5);
  await expect(recipient).toHaveValue(selected!);
  await page.keyboard.press("Escape");
  await expect(contacts.first()).toBeVisible();
  const values = await contacts.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("title")),
  );
  expect(values).not.toContain(owner);
  expect(new Set(values).size).toBe(values.length);
  await contacts.last().click();
  await expect(
    page.getByLabel("Recipient address", { exact: true }),
  ).toHaveValue(values.at(-1)!);
});

test("accessible dashboard and failed reads retain the last balance", async ({
  page,
}) => {
  await start(page);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(
      page.getByRole("button", { name: "Dark mode" }),
    ).toHaveAttribute("aria-pressed", String(colorScheme === "dark"));
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  }
  await page.route("http://127.0.0.1:8000/rpc", (route) => route.abort());
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(page.getByText("Balance may be out of date")).toBeVisible();
  await expect(page.getByTestId("balance")).toHaveText("100");
});

test("another tab is read-only and reload keeps the same identities", async ({
  page,
  context,
}) => {
  const visitor = await create(page);
  const other = await context.newPage();
  await other.goto("/");
  await expect(
    other.getByRole("button", { name: "Start demo", exact: true }),
  ).toBeDisabled();
  await expect(other.getByTestId("funding-address")).toHaveText(visitor);
  await other.close();
  await page.reload();
  await expect(page.getByTestId("funding-address")).toHaveText(visitor);
  await expect(
    page.getByRole("button", { name: "Start demo", exact: true }),
  ).toBeEnabled();
});

test("storage failure stops before funding", async ({ page }) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new Error("Storage blocked");
    };
  });
  await page.goto("/");
  await page
    .getByRole("button", { name: "Create demo wallet", exact: true })
    .click();
  await expect(
    page.getByText(
      "Browser storage is unavailable. Enable storage before continuing.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByTestId("funding-address")).not.toBeVisible();
});

test("a check that fails before signing keeps the form editable", async ({
  browser,
  page,
}) => {
  test.skip(live, "Runs on the local network only.");
  const other = await browser.newContext();
  const recipient = await start(await other.newPage());
  await start(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Recipient address").fill(recipient);
  await dialog.getByLabel("Amount", { exact: true }).fill("101");
  await dialog
    .getByRole("button", { name: "Send credits", exact: true })
    .click();
  // Simulation refuses the overspend before anything is signed.
  await expect(dialog.getByRole("alert")).toContainText(
    "Not enough demo credits",
  );
  await expect(dialog.getByLabel("Amount", { exact: true })).toHaveValue("101");
  // Nothing was signed, so the form stays editable and the next attempt succeeds.
  await dialog.getByLabel("Amount", { exact: true }).fill("7");
  await dialog
    .getByRole("button", { name: "Send credits", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  await expect(page.getByTestId("balance")).toHaveText("93");
  await other.close();
});

for (const shared of [false, true]) {
  test(`concurrent sends to ${shared ? "a shared recipient" : "disjoint pairs"} settle once per key`, async () => {
    test.skip(live, "Runs on the local network only.");
    const c = await config();
    const wallets = Array.from({ length: shared ? 3 : 4 }, () => newSession(c));
    const addresses = wallets.map((s) => accountFor(s).address);
    const client = (s: Session, persist = () => {}) =>
      payments(c, s, persist, () => {});
    for (const wallet of wallets) {
      const response = await fetch(
        `${c.faucetUrl}?addr=${accountFor(wallet).address}`,
      );
      expect(response.ok).toBe(true);
      await client(wallet).setup();
    }
    const sends = [7, 11].map((amount, i) => ({
      action: "send" as const,
      amount: String(amount),
      id: "",
      operation: operationId(),
      recipient: addresses[shared ? 2 : i + 2]!,
    }));
    // Pause both writers at the save boundary. Both simulations then use the
    // same activity counters, independent of local ledger close timing.
    const paused = new Error("Saved before broadcast");
    for (const [i, intent] of sends.entries()) {
      await expect(
        client(wallets[i]!, () => {
          wallets[i] = structuredClone(wallets[i]!);
          throw paused;
        }).execute(intent),
      ).rejects.toBe(paused);
      expect(wallets[i]!.journal[intent.operation]?.confirmed).toBe(false);
    }
    const submit = (i: number) => client(wallets[i]!).execute(sends[i]!);
    const outcomes = await Promise.allSettled([submit(0), submit(1)]);
    const failed = outcomes.findIndex((result) => result.status === "rejected");
    expect(
      outcomes.filter((result) => result.status === "rejected"),
    ).toHaveLength(shared ? 1 : 0);
    const rows = sends.map((intent, i) => ({
      from: addresses[i],
      to: intent.recipient,
      operation: intent.operation,
      id: `${addresses[i]}:${intent.operation}`,
      amount: BigInt(intent.amount),
      kind: "Transfer",
      state: "Paid",
    }));
    async function verify(order: number[]) {
      for (const [i, wallet] of wallets.entries()) {
        const entries = order
          .map((index) => rows[index]!)
          .filter(
            (row) => row.from === addresses[i] || row.to === addresses[i],
          );
        const balance = entries.reduce(
          (sum, row) =>
            sum + (row.from === addresses[i] ? -row.amount : row.amount),
          100n,
        );
        expect(await readDashboard(c, wallet)).toEqual({
          balance,
          count: BigInt(entries.length),
          entries,
        });
      }
    }
    if (shared) {
      const loser = outcomes[failed]!;
      if (loser.status !== "rejected") throw new Error("Expected a conflict");
      expect(loser.reason).toBeInstanceOf(RevertedTransaction);
      expect(loser.reason.message).toContain(
        "Another transaction changed the same data first",
      );
      expect(
        wallets[failed]!.journal[sends[failed]!.operation],
      ).toBeUndefined();
      await verify([1 - failed]);
      await submit(failed);
      await verify([failed, 1 - failed]);
    } else await verify([0, 1]);
  });
}

// Simulation fixes each transaction's footprint. A registration writes the
// directory slot that the counter names, so of two registrations simulated
// from the same count, the later one writes outside its footprint and fails.
// A ledger can close between the two simulations, so the race repeats with new
// wallets until one conflict happens.
test("concurrent registrations: the later one fails clearly, and a retry lands", async () => {
  test.skip(live, "Runs on the local network only.");
  test.setTimeout(300_000);
  const c = await config();
  const setup = (s: Session) =>
    payments(
      c,
      s,
      () => {},
      () => {},
    ).setup();
  let conflicts = 0;
  for (let round = 0; round < 5 && conflicts === 0; round++) {
    const wallets = [newSession(c), newSession(c)];
    for (const s of wallets) {
      const response = await fetch(
        `${c.faucetUrl}?addr=${accountFor(s).address}`,
      );
      expect(response.ok).toBe(true);
    }
    const results = await Promise.allSettled(wallets.map(setup));
    for (const [i, result] of results.entries()) {
      if (result.status === "fulfilled") continue;
      conflicts++;
      expect((result.reason as Error).message).toContain(
        "Another transaction changed the same data first",
      );
      // The explicit retry simulates again from the new count.
      await setup(wallets[i]!);
    }
    for (const s of wallets) expect(s.ready).toBe(true);
  }
  expect(conflicts).toBeGreaterThan(0);
});

test("unreadable browser storage stops before a wallet is created", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.getItem = () => {
      throw new DOMException("Storage blocked", "SecurityError");
    };
  });
  await page.goto("/");
  const message = page.getByRole("alert").filter({
    hasText: "Browser storage is unavailable",
  });
  await expect(message).toBeVisible();
  await page
    .getByRole("button", { name: "Create demo wallet", exact: true })
    .click();
  await expect(message).toBeVisible();
  await expect(page.getByTestId("funding-address")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Reset Demo", exact: true }),
  ).toHaveCount(0);
});
