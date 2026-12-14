import { expect, test, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFile } from "node:fs/promises";
import { address, lamports } from "@solana/kit";
import {
  deploymentKey,
  parseDeployment,
  pda,
  rpc,
} from "../../src/chain/config";
import { fetchDirectory, Kind, State } from "../../src/chain/generated";
import {
  newSession,
  operationId,
  type Session,
  type Intent,
} from "../../src/chain/session";
import {
  payments,
  entryAddress,
  readAccount,
  readDashboard,
  profileAddress,
  tokenAddress,
  membersAddress,
} from "../../src/chain/payments";
import { canonicalScenario } from "../../../../../conformance/scenario";
import {
  browserScenario,
  create as createWallet,
  form,
  refresh,
  select,
  start as startWallet,
} from "./driver";

const c = parseDeployment(
  JSON.parse(await readFile("public/local.json", "utf8")),
);
async function fund(recipient: string) {
  const client = rpc(c);
  const hash = await client
    .requestAirdrop(address(recipient), lamports(1_000_000_000n), {
      commitment: "confirmed",
    })
    .send();
  await expect
    .poll(
      async () =>
        (await client.getSignatureStatuses([hash]).send()).value[0]
          ?.confirmationStatus,
    )
    .toMatch(/confirmed|finalized/);
}
async function contact() {
  const s = await newSession(c);
  await fund(s.key.address);
  await payments(
    c,
    s,
    () => {},
    () => {},
  ).setup();
  return s.key.address;
}
const create = (page: Page) => createWallet(page, fund);
const start = (page: Page) => startWallet(page, fund);
test("canonical independent-user scenario and external SPL balance", async ({
  browser,
  viewport,
}) => {
  const contexts = {
    a: await browser.newContext({ viewport }),
    b: await browser.newContext({ viewport }),
  };
  try {
    const pages = {
      a: await contexts.a.newPage(),
      b: await contexts.b.newPage(),
    };
    await canonicalScenario(pages, browserScenario(c, pages, fund).driver);
  } finally {
    await contexts.a.close();
    await contexts.b.close();
  }
});
test("prefunded profile, token account and entry still allow registration and payment", async () => {
  const recipient = await contact();
  const session = await newSession(c);
  const owner = address(session.key.address);
  const operation = operationId();
  for (const key of [
    owner,
    await profileAddress(c, owner),
    await tokenAddress(c, owner),
    await entryAddress(c, owner, operation),
  ])
    await fund(key);
  const app = payments(
    c,
    session,
    () => {},
    () => {},
  );
  await app.setup();
  await app.execute({
    action: "send",
    recipient,
    amount: "5",
    operation,
    id: "",
  });
  expect((await readAccount(c, owner)).balance).toBe(95n);
  expect((await readAccount(c, address(recipient))).balance).toBe(105n);
});
test("a reload after broadcast recovers registration, requests and both responses", async () => {
  // Simulate a crash before the confirmed journal can be written. Reopen only the
  // previous durable snapshot, whose signed bytes have already reached the validator.
  async function interrupt(session: Session, intent?: Intent) {
    const label = intent?.operation ?? "register";
    let saved: Session | undefined;
    const run = (working: Session, persist: () => void) => {
      const app = payments(c, working, persist, () => {});
      return intent ? app.execute(intent) : app.setup();
    };
    const persist = () => {
      if (session.journal[label]?.confirmed) throw new Error("interrupted");
      saved = structuredClone(session);
    };
    await expect(run(session, persist)).rejects.toThrow("interrupted");
    if (!saved || saved.journal[label]?.confirmed !== false)
      throw new Error("Missing pre-broadcast record");
    const original = saved.journal[label]!.hash;
    const restored = saved;
    await run(restored, () => {});
    expect(restored.journal[label]?.hash).toBe(original);
    return restored;
  }
  let a = await newSession(c),
    b = await newSession(c);
  await fund(a.key.address);
  await fund(b.key.address);
  a = await interrupt(a);
  b = await interrupt(b);
  for (const action of ["approve", "decline"] as const) {
    const operation = operationId();
    a = await interrupt(a, {
      action: "request",
      recipient: b.key.address,
      id: "",
      operation,
      amount: "7",
    });
    b = await interrupt(b, {
      action,
      recipient: a.key.address,
      id: await entryAddress(c, address(a.key.address), operation),
      operation: operationId(),
      amount: "7",
    });
  }
  const sent = await readDashboard(c, a);
  const received = await readDashboard(c, b);
  expect([sent.balance, received.balance]).toEqual([107n, 93n]);
  expect(sent.entries).toHaveLength(2);
  expect(received.entries).toEqual(sent.entries);
});
test("directory pages omit self and contacts fill the recipient", async ({
  page,
}) => {
  for (let i = 0; i < 7; i++) await contact();
  const owner = await start(page);
  const directory = page.getByRole("region", { name: "Your contacts" });
  const contacts = directory.getByRole("button", { name: /^Send to / });
  await expect(contacts).toHaveCount(5);
  const more = directory.getByRole("button", { name: "Load more contacts" });
  const members = await membersAddress(c, 0n);
  await page.route(c.rpcUrl, (route) => {
    const body = route.request().postDataJSON();
    return body.method === "getMultipleAccounts" &&
      body.params[0].includes(members)
      ? route.abort()
      : route.continue();
  });
  await more.click();
  await expect(
    directory.getByText(/Contacts could not be refreshed/),
  ).toBeVisible();
  await expect(contacts).toHaveCount(5);
  await page.unrouteAll({ behavior: "wait" });
  await more.click();
  await expect.poll(() => contacts.count()).toBeGreaterThan(5);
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
test("reload restores one wallet and a second tab cannot write", async ({
  page,
  context,
}) => {
  const owner = await start(page);
  await page.reload();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(
    await page.evaluate(
      (key) => JSON.parse(localStorage.getItem(key)!).key.address,
      deploymentKey(c),
    ),
  ).toBe(owner);
  const second = await context.newPage();
  await second.goto("/");
  await expect(second.getByText("Read-only tab")).toBeVisible();
  await expect(
    second.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  await second.close();
});
test("rejected registration retries identical saved bytes", async ({
  page,
}) => {
  await create(page);
  let reject = true;
  const originals = new Set<string>();
  const recovered = new Set<string>();
  await page.route(c.rpcUrl, async (route) => {
    const body = route.request().postDataJSON();
    if (body.method === "sendTransaction") {
      if (reject) {
        originals.add(body.params[0]);
        await route.fulfill({
          json: {
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32000, message: "RPC unavailable" },
          },
        });
        return;
      }
      if (originals.has(body.params[0])) recovered.add(body.params[0]);
    }
    await route.continue();
  });
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Progress saved");
  reject = false;
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(originals.size).toBe(1);
  expect(recovered).toEqual(originals);
  await expect(page.getByTestId("activity-row")).toHaveCount(0);
});
test("lost payment confirmation rechecks without paying twice", async ({
  page,
}) => {
  // Move the browser clock past the confirmation deadline after broadcast.
  const recipient = await contact();
  await start(page);
  let broadcast = false;
  await page.route(c.rpcUrl, async (route) => {
    const body = route.request().postDataJSON();
    if (body.method === "sendTransaction") {
      const response = await route.fetch();
      broadcast = true;
      await page.clock.setFixedTime(Date.now() + 121_000);
      await route.fulfill({ response });
    } else if (broadcast && body.method === "getSignatureStatuses")
      await route.abort();
    else await route.continue();
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await select(page, recipient);
  await page.getByLabel("Amount", { exact: true }).fill("7");
  await page.getByRole("button", { name: "Send credits", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Outcome unknown",
    { timeout: 150_000 },
  );
  const next = await page.context().newPage();
  await next.goto("/");
  await expect(next.getByText("Read-only tab")).toBeVisible();
  await page.close();
  await expect(next.getByTestId("balance")).toHaveText("93");
  let sentAgain = false;
  await next.route(c.rpcUrl, (route) => {
    const { method } = route.request().postDataJSON();
    if (method === "sendTransaction") sentAgain = true;
    return method === "getSignatureStatuses" ? route.abort() : route.continue();
  });
  const recheck = next.getByRole("button", {
    name: "Recheck original operation",
    exact: true,
  });
  await recheck.click();
  await expect(recheck).toBeHidden();
  await expect(next.getByTestId("activity-row")).toHaveCount(1);
  expect(sentAgain).toBe(false);
});
test("delayed payment state reconciles automatically", async ({ page }) => {
  const recipient = await contact();
  const owner = await start(page);
  let entry: string | undefined;
  let hidden = false;
  const broadcasts = new Set<string>();
  await page.route(c.rpcUrl, async (route) => {
    const body = route.request().postDataJSON();
    if (body.method === "sendTransaction") {
      broadcasts.add(body.params[0]);
      const operation = await page.evaluate(
        (key) =>
          JSON.parse(localStorage.getItem(key)!).intent.operation as string,
        deploymentKey(c),
      );
      entry = await entryAddress(c, address(owner), operation);
    }
    if (
      !hidden &&
      body.method === "getAccountInfo" &&
      body.params[0] === entry
    ) {
      const response = await route.fetch();
      const result = await response.json();
      if (result.result.value) {
        hidden = true;
        result.result.value = null;
      }
      await route.fulfill({ json: result });
    } else await route.continue();
  });
  await form(page, "Send", recipient, "7");
  expect(hidden).toBe(true);
  expect(broadcasts.size).toBe(1);
  await expect(page.getByTestId("balance")).toHaveText("93");
});
test("failure retains inputs and stale reads retain the balance", async ({
  page,
}) => {
  const recipient = await contact();
  await start(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await select(page, recipient);
  await page.getByLabel("Amount", { exact: true }).fill("101");
  await page.getByRole("button", { name: "Send credits", exact: true }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "Not enough demo credits",
  );
  await expect(page.getByLabel("Amount", { exact: true })).toHaveValue("101");
  // Nothing was signed, so the form stays editable and the next attempt succeeds.
  await page.getByLabel("Amount", { exact: true }).fill("7");
  await page.getByRole("button", { name: "Send credits", exact: true }).click();
  await expect(page.getByRole("dialog")).not.toBeVisible();
  await expect(page.getByTestId("balance")).toHaveText("93");
  await page.route(c.rpcUrl, (route) => route.abort());
  await refresh(page);
  await expect(page.getByText("Balance may be out of date")).toBeVisible();
  await expect(page.getByTestId("balance")).toHaveText("93");
  await page.unrouteAll({ behavior: "wait" });
});
test("light and dark address-only UI is accessible and fits the viewport", async ({
  page,
}) => {
  await start(page);
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.reload();
    await expect(page.getByTestId("balance")).toHaveText("100");
    await expect(
      page.getByRole("button", { name: "Dark mode", exact: true }),
    ).toHaveAttribute("aria-pressed", String(scheme === "dark"));
    expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
});

async function fourWallets() {
  // Earlier tests share this validator's directory. Start the race where four
  // registrations fit in one page, so none crosses a page boundary.
  const directoryCount = async () =>
    (await fetchDirectory(rpc(c), await pda(c, "directory"))).data.count;
  while ((await directoryCount()) % 32n > 28n) await contact();
  const sessions = await Promise.all(
    Array.from({ length: 4 }, () => newSession(c)),
  );
  await Promise.all(sessions.map((s) => fund(s.key.address)));
  await Promise.all(
    sessions.map((s) =>
      payments(
        c,
        s,
        () => {},
        () => {},
      ).setup(),
    ),
  );
  return sessions;
}

async function send(from: Session, to: Session, amount: bigint) {
  const operation = operationId();
  const sender = address(from.key.address);
  const recipient = address(to.key.address);
  await payments(
    c,
    from,
    () => {},
    () => {},
  ).execute({
    action: "send",
    recipient,
    amount: String(amount),
    id: "",
    operation,
  });
  return {
    id: await entryAddress(c, sender, operation),
    from: sender,
    to: recipient,
    amount,
    kind: Kind.Transfer,
    state: State.Paid,
  };
}

test("two concurrent sends between disjoint pairs have independent balances and histories", async () => {
  const wallets = await fourWallets();
  const pairs = [
    [wallets[0]!, wallets[1]!, 7n],
    [wallets[2]!, wallets[3]!, 13n],
  ] as const;
  const rows = await Promise.all(
    pairs.map(([from, to, amount]) => send(from, to, amount)),
  );
  for (const [index, [from, to, amount]] of pairs.entries()) {
    expect(await readDashboard(c, from)).toEqual({
      balance: 100n - amount,
      count: 1n,
      canReorganize: true,
      entries: [rows[index]],
    });
    expect(await readDashboard(c, to)).toEqual({
      balance: 100n + amount,
      count: 1n,
      canReorganize: true,
      entries: [rows[index]],
    });
  }
});

// The shared profile is write-locked. Inclusion order may differ from submission order.
test("concurrent registrations and payments to one account all land", async () => {
  const [recipient, ...payers] = await fourWallets();
  const rows = await Promise.all(
    payers.map((payer) => send(payer, recipient!, 1n)),
  );
  const received = await readDashboard(c, recipient!);
  expect(received.balance).toBe(103n);
  expect(received.count).toBe(3n);
  expect(received.entries).toHaveLength(3);
  expect(received.entries).toEqual(expect.arrayContaining(rows));
  for (const [index, payer] of payers.entries()) {
    expect(await readDashboard(c, payer)).toEqual({
      balance: 99n,
      count: 1n,
      canReorganize: true,
      entries: [rows[index]],
    });
  }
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
