import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import {
  failureText,
  writeEvidence,
  type Viewport,
} from "../../scripts/evidence";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import {
  canonicalScenario,
  type User,
} from "../../../../../conformance/scenario";
import { parseDeployment, server, deploymentKey } from "../../src/chain/config";
import {
  accountFor,
  entryId,
  newSession,
  loadSession,
  operationId,
  type Session,
} from "../../src/chain/session";
import {
  payments,
  buildCall,
  buildRaw,
  MAX_GAS_AMOUNT,
  readDashboard,
  readEntry,
  operationBytes,
  view,
} from "../../src/chain/payments";
import { transact, RevertedTransaction } from "../../src/chain/transactions";

const live = process.env.LIVE === "1";
const config = () =>
  parseDeployment(
    JSON.parse(
      readFileSync(
        live ? "public/deployment.json" : "public/local.json",
        "utf8",
      ),
    ),
    live ? process.env.VITE_RPC_URL : undefined,
    live ? process.env.VITE_APTOS_API_KEY : undefined,
  );
function save(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
/** Funds a fixture user and returns the funding transaction hashes. */
async function fund(address: string): Promise<string[]> {
  const c = config();
  if (!live) {
    const response = await fetch(
      `http://127.0.0.1:8181/mint?address=${address}&amount=30000000`,
      { method: "POST" },
    );
    if (!response.ok) throw new Error("Local funding failed.");
    const hashes = (await response.json()) as string[];
    // The local faucet can omit the 0x prefix. Record the canonical node hash.
    const receipts = await Promise.all(
      hashes.map((hash) =>
        server(c).waitForTransaction({ transactionHash: hash }),
      ),
    );
    return receipts.map((receipt) => receipt.hash);
  }
  // The funder always signs with the current deployer. Only its journal is
  // saved, per deployment, so a redeploy never reuses an old signer.
  const path = `.local/browser-funder-${c.package}.json`;
  const wallet = JSON.parse(
    readFileSync(".local/testnet-deployer.json", "utf8"),
  );
  const s: Session = {
    ...newSession(c),
    key: wallet.privateKey,
    journal: existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8")).journal
      : {},
  };
  const hash = await transact(
    c,
    s,
    () => save(path, { journal: s.journal }),
    () => {},
    `fund:${address}`,
    () =>
      server(c).transaction.build.simple({
        sender: accountFor(s).address,
        data: {
          function: "0x1::aptos_account::transfer",
          functionArguments: [address, 20000000n],
        },
        options: { maxGasAmount: MAX_GAS_AMOUNT },
      }),
  );
  return [hash];
}
async function create(page: Page) {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Create demo wallet", exact: true })
    .click();
  const address = await page.getByTestId("funding-address").innerText();
  const funding = await fund(address);
  return { address, funding };
}
async function start(page: Page) {
  const created = await create(page);
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  return created;
}
test("canonical independent-user scenario, external transfer, reload, and reset", async ({
  browser,
}, info) => {
  const c = config();
  const a = await browser.newContext({ viewport: info.project.use.viewport });
  const b = await browser.newContext({ viewport: info.project.use.viewport });
  const pages = { a: await a.newPage(), b: await b.newPage() };
  const addresses: Record<User, string> = { a: "", b: "" };
  const sessions: Partial<Record<User, Session>> = {};
  const transactions: { step: string; hash: string }[] = [];
  // The app clears finished journal entries, so collect the hashes that each
  // page submits and assign them to the scenario step that sent them.
  const submitted: Record<User, Promise<string | undefined>[]> = {
    a: [],
    b: [],
  };
  for (const user of ["a", "b"] as const)
    pages[user].on("response", (response) => {
      if (
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/v1/transactions") &&
        response.ok()
      )
        submitted[user].push(
          response.json().then(
            (body: { hash?: string }) => body.hash,
            () => undefined,
          ),
        );
    });
  const record = async (user: User, step: string) => {
    for (const hash of await Promise.all(submitted[user].splice(0)))
      if (hash && !transactions.some((t) => t.hash === hash))
        transactions.push({ step, hash });
    // Keep the session, so the final balances can be read after a reset.
    const raw = await pages[user].evaluate(
      (key) => localStorage.getItem(key),
      deploymentKey(c),
    );
    sessions[user] =
      loadSession(c, { getItem: () => raw } as unknown as Storage) ??
      sessions[user];
  };
  let pending = "";
  let failure: unknown;
  try {
    await canonicalScenario(pages, {
      start: async (user) => {
        const created = await start(pages[user]);
        addresses[user] = created.address;
        for (const hash of created.funding)
          transactions.push({ step: `fund-${user}`, hash });
        await record(user, `register-${user}`);
      },
      payment: async (user, action, amount) => {
        const page = pages[user];
        await page.getByRole("button", { name: action, exact: true }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByLabel("Recipient address")).toHaveValue("");
        await dialog
          .getByLabel("Recipient address")
          .fill(addresses[user === "a" ? "b" : "a"]);
        await dialog.getByLabel("Amount", { exact: true }).fill(amount);
        await dialog
          .getByRole("button", {
            name: action === "Send" ? "Send credits" : "Create request",
            exact: true,
          })
          .click();
        await expect(dialog).not.toBeVisible();
        if (action === "Request") pending = amount;
        await record(user, `${action.toLowerCase()}${amount}`);
      },
      resolve: async (user, action) => {
        const page = pages[user];
        await page
          .getByRole("button", { name: "Refresh", exact: true })
          .click();
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect(
          page.getByRole("button", { name: action, exact: true }),
        ).toHaveCount(0);
        await record(user, `${action.toLowerCase()}${pending}`);
      },
      expectState: async (user, balance, count) => {
        await pages[user]
          .getByRole("button", { name: "Refresh", exact: true })
          .click();
        await expect(pages[user].getByTestId("balance")).toHaveText(balance);
        await expect(pages[user].getByTestId("activity-row")).toHaveCount(
          count,
        );
      },
      reload: async (user) => {
        await pages[user].reload();
        await expect(pages[user].getByTestId("balance")).toBeVisible();
      },
      externalTransfer: async () => {
        const raw = await pages.b.evaluate(
          (key) => localStorage.getItem(key)!,
          deploymentKey(c),
        );
        const s = loadSession(c, { getItem: () => raw } as unknown as Storage)!;
        const hash = await transact(
          c,
          s,
          () => save(`.local/browser-external-${info.project.name}.json`, s),
          () => {},
          "external:3",
          () =>
            server(c).transaction.build.simple({
              sender: accountFor(s).address,
              data: {
                function: "0x1::primary_fungible_store::transfer",
                typeArguments: ["0x1::fungible_asset::Metadata"],
                functionArguments: [c.metadata, addresses.a, 3n],
              },
              options: { maxGasAmount: 20000 },
            }),
        );
        await pages.b.evaluate(
          ({ key, raw }) => localStorage.setItem(key, raw),
          { key: deploymentKey(c), raw: JSON.stringify(s) },
        );
        transactions.push({ step: "external3", hash });
        sessions.b = s;
      },
      reset: async (user) => {
        await pages[user]
          .getByRole("button", { name: "Reset Demo", exact: true })
          .click();
        await pages[user]
          .getByRole("button", { name: "Reset and remove wallet" })
          .click();
        await pages[user]
          .getByRole("button", { name: "Create demo wallet", exact: true })
          .click();
        await expect(pages[user].getByTestId("funding-address")).not.toHaveText(
          addresses[user],
        );
      },
    });
  } catch (error) {
    failure = error;
  }
  try {
    // Record what the chain shows now, for a pass or a failure.
    if (sessions.a && sessions.b) {
      const [x, y] = await Promise.all([
        readDashboard(c, sessions.a),
        readDashboard(c, sessions.b),
      ]);
      await writeEvidence(
        c,
        !live,
        {
          result: failure ? "failed" : "passed",
          ...(failure ? { failure: failureText(failure) } : {}),
          balances: { a: x.balance.toString(), b: y.balance.toString() },
          activity: { a: Number(x.count), b: Number(y.count) },
          transactions,
        },
        info.project.name as Viewport,
      );
    }
    if (failure) throw failure;
  } finally {
    await a.close();
    await b.close();
  }
});

test("directory pagination and accessible light/dark layout", async ({
  page,
}) => {
  test.skip(live, "Additional registrations use the local faucet.");
  const c = config();
  for (let i = 0; i < 7; i++) {
    const s = newSession(c);
    await fund(accountFor(s).address);
    await payments(
      c,
      s,
      () => save(`.local/contact-${i}.json`, s),
      () => {},
    ).setup();
  }
  const owner = await start(page);
  const directory = page.getByRole("region", { name: "Your contacts" });
  const contacts = directory.getByRole("button", { name: /^Send to / });
  await expect(contacts).toHaveCount(5);
  const more = directory.getByRole("button", { name: "Load more contacts" });
  const views = "**/v1/view*";
  await page.route(views, (route) => route.abort());
  await more.click();
  await expect(directory.getByRole("alert")).toBeVisible();
  await expect(contacts).toHaveCount(5);
  await page.unroute(views);
  const selected = await contacts.first().getAttribute("title");
  await page.route(views, async (route) => {
    await expect(page.getByLabel("Recipient address")).toHaveValue(selected!);
    await route.continue();
  });
  await more.click();
  await contacts.first().click();
  await expect
    .poll(() => page.locator('button[aria-label^="Send to "]').count())
    .toBeGreaterThan(5);
  await expect(page.getByLabel("Recipient address")).toHaveValue(selected!);
  await page.keyboard.press("Escape");
  await page.unroute(views);
  await expect.poll(() => contacts.count()).toBeGreaterThan(5);
  const values = await contacts.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("title")),
  );
  expect(values).not.toContain(owner.address);
  expect(new Set(values).size).toBe(values.length);
  await contacts.last().click();
  await expect(page.getByLabel("Recipient address")).toHaveValue(
    values.at(-1)!,
  );
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Dark mode" }).click();
  await page.evaluate(async () => {
    await Promise.all(
      document.getAnimations().map((animation) => animation.finished),
    );
  });
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("lost registration acknowledgement confirms the original transaction", async ({
  page,
}) => {
  test.skip(live, "Failure injection is local only.");
  const c = config();
  await create(page);
  let broadcasts = 0;
  await page.route("**/v1/transactions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    broadcasts++;
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(broadcasts).toBe(1);
  expect(
    await page.evaluate(
      (key) =>
        Object.values(JSON.parse(localStorage.getItem(key)!).journal).every(
          (r) => (r as { confirmed: boolean }).confirmed,
        ),
      deploymentKey(c),
    ),
  ).toBe(true);
});

test("a new tab reconciles a send after the broadcast reply is lost", async ({
  page,
  context,
}) => {
  test.skip(live, "Failure injection is local only.");
  const c = config();
  const receiver = newSession(c);
  const address = accountFor(receiver).address;
  await fund(address);
  await payments(
    c,
    receiver,
    () => save(".local/lost-send.json", receiver),
    () => {},
  ).setup();
  await start(page);
  let broadcasts = 0;
  await context.route("**/v1/transactions", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    broadcasts++;
    await route.fetch();
    await route.abort();
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Recipient address").fill(address);
  await dialog.getByLabel("Amount", { exact: true }).fill("7");
  await dialog.getByRole("button", { name: "Send credits" }).click();
  await expect(
    dialog.getByRole("button", { name: "Recheck original operation" }),
  ).toBeVisible();
  await expect
    .poll(async () => (await readDashboard(c, receiver)).balance)
    .toBe(107n);
  const next = await context.newPage();
  await page.close();
  await next.goto("/");
  await next.reload();
  await next
    .getByRole("button", { name: "Recheck original operation" })
    .click();
  await expect(next.getByTestId("balance")).toHaveText("93");
  await expect(
    next.getByRole("button", { name: "Send", exact: true }),
  ).toBeEnabled();
  expect(broadcasts).toBe(1);
  expect((await readDashboard(c, receiver)).count).toBe(1n);
});

test("second tab cannot write and private files cannot be served", async ({
  page,
  context,
  request,
}) => {
  test.skip(live, "Local server check.");
  await start(page);
  const second = await context.newPage();
  await second.goto("/");
  await expect(
    second.getByText("Read-only tab", { exact: true }),
  ).toBeVisible();
  await expect(
    second.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  expect((await request.get("/.local/local-deployer.json")).status()).toBe(403);
  await second.close();
});

// Registrations and payments sent at the same time, some to one account, all land.
// No write depends on a value that the client read before signing.
test("concurrent registrations and payments to one account all land", async () => {
  test.skip(live, "Additional fixtures use the local faucet.");
  test.setTimeout(180_000);
  const c = config();
  const sessions = Array.from({ length: 4 }, () => newSession(c));
  const app = (s: Session) =>
    payments(
      c,
      s,
      () => save(`.local/concurrent-${accountFor(s).address}.json`, s),
      () => {},
    );
  await Promise.all(sessions.map((s) => fund(accountFor(s).address)));
  await Promise.all(sessions.map((s) => app(s).setup()));
  const [recipient, ...payers] = sessions;
  const to = accountFor(recipient!).address;
  const rows = await Promise.all(
    payers.map(async (s) => {
      const from = accountFor(s).address;
      const operation = operationId();
      const id = entryId(from, operation);
      await app(s).execute({
        action: "send",
        recipient: to,
        amount: "1",
        id,
        operation,
      });
      return {
        id,
        from,
        to,
        operation,
        amount: 1n,
        kind: "Transfer",
        state: "Paid",
      };
    }),
  );
  const dashboard = await readDashboard(c, recipient!);
  expect(dashboard.balance).toBe(103n);
  expect(dashboard.count).toBe(3n);
  expect(dashboard.entries).toHaveLength(rows.length);
  expect(dashboard.entries).toEqual(expect.arrayContaining(rows));
  for (const [index, s] of payers.entries()) {
    expect(await view(c, "paymvc::registered", [accountFor(s).address])).toBe(
      true,
    );
    expect(await readDashboard(c, s)).toEqual({
      balance: 99n,
      count: 1n,
      entries: [rows[index]],
    });
  }
});

test("unrelated sends keep exact independent balances and histories", async () => {
  test.skip(live, "Additional wallets use the local faucet.");
  const c = config();
  const pairs = [1n, 2n].map((amount) => ({
    amount,
    payer: newSession(c),
    recipient: newSession(c),
    operation: operationId(),
  }));
  const app = (s: Session) =>
    payments(
      c,
      s,
      () => save(`.local/pair-${accountFor(s).address}.json`, s),
      () => {},
    );
  const users = pairs.flatMap(({ payer, recipient }) => [payer, recipient]);
  await Promise.all(users.map((s) => fund(accountFor(s).address)));
  await Promise.all(users.map((s) => app(s).setup()));
  await Promise.all(
    pairs.map(async ({ payer, recipient, operation, amount }) => {
      const from = accountFor(payer).address,
        to = accountFor(recipient).address;
      const id = entryId(from, operation);
      await app(payer).execute({
        action: "send",
        amount: String(amount),
        recipient: to,
        id,
        operation,
      });
      const entries = [
        { id, from, to, operation, amount, kind: "Transfer", state: "Paid" },
      ];
      expect(await readDashboard(c, payer)).toEqual({
        balance: 100n - amount,
        count: 1n,
        entries,
      });
      expect(await readDashboard(c, recipient)).toEqual({
        balance: 100n + amount,
        count: 1n,
        entries,
      });
    }),
  );
});

test("failed payments roll back state and competing resolutions settle once", async () => {
  test.skip(live, "Adversarial fixtures use the local faucet.");
  const c = config();
  const a = newSession(c),
    b = newSession(c);
  const persist = (s: Session) => () =>
    save(`.local/adversarial-${accountFor(s).address}.json`, s);
  for (const s of [a, b]) {
    await fund(accountFor(s).address);
    await payments(c, s, persist(s), () => {}).setup();
  }
  const op = (n: number) => n.toString(16).padStart(64, "0");
  const submit = async (
    s: Session,
    label: string,
    name: string,
    args: (string | bigint | Uint8Array)[],
    expectedAbort?: string,
  ) => {
    let hash: string | undefined;
    const attempt = transact(
      c,
      s,
      () => {
        persist(s)();
        hash ??= s.journal[label]?.hash;
      },
      () => {},
      label,
      // Unchecked, so that the failures land on chain and prove the rollback.
      (ledger) => buildRaw(c, s, ledger, name, args),
    );
    if (!expectedAbort) return attempt;
    await expect(attempt).rejects.toBeInstanceOf(RevertedTransaction);
    const receipt = await server(c).waitForTransaction({
      transactionHash: hash!,
      options: { checkSuccess: false },
    });
    expect(receipt.success).toBe(false);
    expect(receipt.vm_status).toContain(expectedAbort);
  };
  const requester = accountFor(a).address;
  // The app's own builder refuses the same overspend before signing.
  await expect(
    buildCall(c, a, await server(c).getLedgerInfo(), "send", [
      accountFor(b).address,
      101n,
      operationBytes(op(1)),
    ]),
  ).rejects.toThrow("Not enough demo credits or APT for gas");
  await expect(
    submit(a, "overspend", "send", [
      accountFor(b).address,
      101n,
      operationBytes(op(1)),
    ]),
  ).rejects.toBeInstanceOf(RevertedTransaction);
  expect(await readEntry(c, requester, op(1))).toBeUndefined();
  expect((await readDashboard(c, a)).count).toBe(0n);
  expect((await readDashboard(c, a)).balance).toBe(100n);
  expect((await readDashboard(c, b)).balance).toBe(100n);
  await submit(a, "request", "request", [
    accountFor(b).address,
    101n,
    operationBytes(op(1)),
  ]);
  const key = [requester, operationBytes(op(1))];
  await expect(
    submit(b, "approve-too-much", "approve", key),
  ).rejects.toBeInstanceOf(RevertedTransaction);
  expect((await readEntry(c, requester, op(1)))?.state).toBe("Pending");
  expect((await readDashboard(c, b)).balance).toBe(100n);
  await expect(
    submit(a, "unauthorized", "decline", key),
  ).rejects.toBeInstanceOf(RevertedTransaction);
  await submit(a, "fund-payer", "send", [
    accountFor(b).address,
    1n,
    operationBytes(op(2)),
  ]);
  const state = () => Promise.all([readDashboard(c, a), readDashboard(c, b)]);
  const beforeReplay = await state();
  expect(beforeReplay.map((d) => d.balance)).toEqual([99n, 101n]);
  for (const dashboard of beforeReplay)
    expect(dashboard).toMatchObject({
      count: 2n,
      entries: [
        { id: entryId(requester, op(2)), state: "Paid", amount: 1n },
        { id: entryId(requester, op(1)), state: "Pending", amount: 101n },
      ],
    });
  const count = await view(c, "paymvc::profile_count");
  await submit(
    a,
    "duplicate-registration",
    "register",
    [],
    "E_ALREADY_REGISTERED",
  );
  expect(await view(c, "paymvc::profile_count")).toEqual(count);
  expect(await view(c, "paymvc::registered", [requester])).toBe(true);
  expect(await state()).toEqual(beforeReplay);
  await submit(
    a,
    "duplicate-send",
    "send",
    [accountFor(b).address, 1n, operationBytes(op(2))],
    "E_OPERATION_USED",
  );
  expect(await state()).toEqual(beforeReplay);
  expect(await readEntry(c, requester, op(2))).toEqual(
    beforeReplay[0].entries[0],
  );
  // Separate signed sequence numbers race to resolve the same pending request.
  const client = server(c);
  const account = await client.getAccountInfo({
    accountAddress: accountFor(b).address,
  });
  const results = await Promise.allSettled(
    ["approve", "decline"].map((action, offset) =>
      transact(
        c,
        b,
        persist(b),
        () => {},
        `race:${action}`,
        () =>
          client.transaction.build.simple({
            sender: accountFor(b).address,
            data: {
              function: `${c.package}::paymvc::${action}`,
              functionArguments: key,
            },
            options: {
              maxGasAmount: 20000,
              accountSequenceNumber:
                BigInt(account.sequence_number) + BigInt(offset),
            },
          }),
      ),
    ),
  );
  expect(
    results.filter((result) => result.status === "fulfilled"),
  ).toHaveLength(1);
  const failed = results.find((result) => result.status === "rejected");
  expect(failed?.status === "rejected" && failed.reason).toBeInstanceOf(
    RevertedTransaction,
  );
  expect((await readEntry(c, requester, op(1)))?.state).toBe("Paid");
  expect((await readDashboard(c, a)).balance).toBe(200n);
  expect((await readDashboard(c, b)).balance).toBe(0n);
  expect((await readDashboard(c, a)).count).toBe(2n);
});

test("a check that fails before signing keeps the form editable", async ({
  browser,
  page,
}) => {
  test.skip(live, "Runs on the local network only.");
  const other = await browser.newContext();
  const recipient = (await start(await other.newPage())).address;
  await start(page);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Recipient address").fill(recipient);
  await dialog.getByLabel("Amount", { exact: true }).fill("101");
  await dialog
    .getByRole("button", { name: "Send credits", exact: true })
    .click();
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
