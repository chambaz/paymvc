import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { requestSuiFromFaucetV2 } from "@mysten/sui/faucet";
import { Transaction } from "@mysten/sui/transactions";
import { fromHex } from "@mysten/sui/utils";
import {
  canonicalScenario,
  type User,
} from "../../../../../conformance/scenario";
import {
  parseDeployment,
  deploymentKey,
  coinType,
  server,
} from "../../src/chain/config";
import {
  accountFor,
  newSession,
  operationId,
  loadSession,
  signerFor,
  entryId,
  type Session,
} from "../../src/chain/session";
import {
  payments,
  paymentCoin,
  readDashboard,
  readContacts,
  readEntry,
} from "../../src/chain/payments";
import { transact } from "../../src/chain/transactions";
import { writeEvidence, type Viewport } from "../../scripts/evidence";

const live = process.env.LIVE === "1";
const config = () =>
  parseDeployment(
    JSON.parse(
      readFileSync(
        live ? "public/deployment.json" : "public/local.json",
        "utf8",
      ),
    ),
  );
function save(path: string, value: unknown) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}
async function fund(address: string) {
  if (!live) {
    await requestSuiFromFaucetV2({
      host: "http://127.0.0.1:9123",
      recipient: address,
    });
    return;
  }
  // The deployment wallet funds browser users. Only its journal is saved.
  const c = config();
  const path = `.local/browser-funder-${c.network}-${c.app}.json`;
  const s: Session = {
    version: 2,
    deployment: deploymentKey(c),
    key: JSON.parse(readFileSync(".local/testnet-deployer.json", "utf8"))
      .privateKey,
    ready: true,
    intent: null,
    journal: existsSync(path)
      ? JSON.parse(readFileSync(path, "utf8")).journal
      : {},
  };
  await transact(
    c,
    s,
    () => save(path, { journal: s.journal }),
    () => {},
    `fund:${address}`,
    async () => {
      const tx = new Transaction();
      tx.transferObjects(
        [tx.splitCoins(tx.gas, [tx.pure.u64(105_000_000)])[0]],
        tx.pure.address(address),
      );
      return tx;
    },
  );
}
async function create(page: Page) {
  await page.goto("/");
  await page
    .getByRole("button", { name: "Create demo wallet", exact: true })
    .click();
  const address = await page.getByTestId("funding-address").innerText();
  await fund(address);
  return address;
}
async function start(page: Page) {
  const address = await create(page);
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  return address;
}
async function form(
  page: Page,
  action: "Send" | "Request",
  recipient: string,
  amount: string,
) {
  await page.getByRole("button", { name: action, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Recipient address")).toHaveValue("");
  await dialog.getByLabel("Recipient address").fill(recipient);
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
}, info) => {
  const c = config();
  const a = await browser.newContext({ viewport: info.project.use.viewport });
  const b = await browser.newContext({ viewport: info.project.use.viewport });
  // The app removes saved transactions after it verifies them, so the test
  // collects each transaction hash when the app saves it.
  const seen = new Set<string>();
  const saved: Record<User, string[]> = { a: [], b: [] };
  for (const [user, context] of [
    ["a", a],
    ["b", b],
  ] as const) {
    await context.exposeFunction("saveHashes", (hashes: string[]) => {
      for (const hash of hashes)
        if (!seen.has(hash)) {
          seen.add(hash);
          saved[user].push(hash);
        }
    });
    await context.addInitScript((key) => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        setItem.call(this, name, value);
        if (this !== localStorage || name !== key) return;
        const journal = JSON.parse(value).journal as Record<
          string,
          { hash: string }
        >;
        void (
          window as unknown as { saveHashes(hashes: string[]): Promise<void> }
        ).saveHashes(Object.values(journal).map((entry) => entry.hash));
      };
    }, deploymentKey(c));
  }
  const pages = { a: await a.newPage(), b: await b.newPage() };
  const addresses: Record<User, string> = { a: "", b: "" };
  // Transaction hashes in scenario order.
  const transactions: { step: string; hash: string }[] = [];
  let requested = "";
  function record(user: User, step: string) {
    for (const hash of saved[user].splice(0)) transactions.push({ step, hash });
  }
  try {
    await canonicalScenario(pages, {
      start: async (user) => {
        addresses[user] = await start(pages[user]);
        record(user, `register-${user}`);
      },
      payment: async (user, action, amount) => {
        await form(
          pages[user],
          action,
          addresses[user === "a" ? "b" : "a"],
          amount,
        );
        if (action === "Request") requested = amount;
        record(user, `${action.toLowerCase()}${amount}`);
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
        record(user, `${action.toLowerCase()}${requested}`);
      },
      expectState: async (user, balance, count) => {
        const page = pages[user];
        await page
          .getByRole("button", { name: "Refresh", exact: true })
          .click();
        await expect(page.getByTestId("balance")).toHaveText(balance);
        await expect(page.getByTestId("activity-row")).toHaveCount(count);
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
        const path = `.local/browser-external-${info.project.name}.json`;
        await transact(
          c,
          s,
          () => save(path, s),
          () => {},
          "external:3",
          async () => {
            const tx = new Transaction();
            tx.transferObjects(
              [await paymentCoin(c, tx, accountFor(s).address, 3n)],
              tx.pure.address(addresses.a),
            );
            return tx;
          },
        );
        await pages.b.evaluate(
          ({ key, raw }) => localStorage.setItem(key, raw),
          { key: deploymentKey(c), raw: JSON.stringify(s) },
        );
        record("b", "external3");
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
    expect(transactions.map((entry) => entry.step)).toEqual([
      "register-a",
      "register-b",
      "send7",
      "request20",
      "approve20",
      "request5",
      "decline5",
      "request9",
      "approve9",
      "external3",
    ]);
    await writeEvidence(
      c,
      !live,
      {
        result: "passed",
        balances: { a: "85", b: "115" },
        activity: { a: 4, b: 4 },
        transactions,
      },
      info.project.name as Viewport,
    );
  } finally {
    await a.close();
    await b.close();
  }
});

// Every write goes through consensus on the shared App, which orders them. So
// concurrent registrations and payments to one account all land, one after another.
test("concurrent registrations and payments to one account all land", async () => {
  test.skip(live, "Additional fixtures use the local faucet.");
  test.setTimeout(180_000);
  const c = config();
  const sessions = Array.from({ length: 4 }, () => newSession(c));
  for (const s of sessions) await fund(accountFor(s).address);
  const app = (s: Session) =>
    payments(
      c,
      s,
      () => {},
      () => {},
    );
  await Promise.all(sessions.map((s) => app(s).setup()));
  const [recipient, ...payers] = sessions;
  const to = accountFor(recipient!).address;
  const rows = await Promise.all(
    payers.map(async (s) => {
      const from = accountFor(s).address;
      const operation = operationId();
      await app(s).execute({
        action: "send",
        recipient: to,
        amount: "1",
        id: "",
        operation,
      });
      return {
        id: entryId(from, operation),
        from,
        to,
        operation,
        amount: 1n,
        kind: "Transfer",
        state: "Paid",
      };
    }),
  );
  // A dashboard read fails for an unregistered wallet, so these also check registration.
  const dashboard = await readDashboard(c, recipient!);
  expect(dashboard.balance).toBe(103n);
  expect(dashboard.count).toBe(3n);
  expect(dashboard.entries).toHaveLength(rows.length);
  expect(dashboard.entries).toEqual(expect.arrayContaining(rows));
  for (const [index, s] of payers.entries()) {
    expect(await readDashboard(c, s)).toEqual({
      balance: 99n,
      count: 1n,
      entries: [rows[index]],
    });
  }
});

test("unrelated payments through the shared App keep independent histories", async () => {
  test.skip(live, "Additional fixtures use the local faucet.");
  test.setTimeout(180_000);
  const c = config();
  const pairs = [1n, 2n].map((amount) => ({
    operation: operationId(),
    payer: newSession(c),
    recipient: newSession(c),
    amount,
  }));
  const wallets = pairs.flatMap(({ payer, recipient }) => [payer, recipient]);
  const client = (wallet: Session) =>
    payments(
      c,
      wallet,
      () => save(`.local/pair-${accountFor(wallet).address}.json`, wallet),
      () => {},
    );
  for (const wallet of wallets) await fund(accountFor(wallet).address);
  await Promise.all(wallets.map((wallet) => client(wallet).setup()));
  await Promise.all(
    pairs.map(({ payer, recipient, amount, operation }) =>
      client(payer).execute({
        action: "send",
        recipient: accountFor(recipient).address,
        amount: String(amount),
        id: "",
        operation,
      }),
    ),
  );
  for (const { payer, recipient, amount, operation } of pairs) {
    const [sent, received] = await Promise.all([
      readDashboard(c, payer),
      readDashboard(c, recipient),
    ]);
    expect(sent.balance).toBe(100n - amount);
    expect(received.balance).toBe(100n + amount);
    expect(sent.count).toBe(1n);
    expect(received.count).toBe(1n);
    expect(sent.entries).toEqual([
      {
        id: entryId(accountFor(payer).address, operation),
        operation,
        from: accountFor(payer).address,
        to: accountFor(recipient).address,
        amount,
        kind: "Transfer",
        state: "Paid",
      },
    ]);
    expect(received.entries).toEqual(sent.entries);
  }
});

test("local validator rejects unauthorized coins, overdrafts, wrong amounts and replay", async () => {
  test.skip(live, "Adversarial transactions are local only.");
  const c = config();
  const client = server(c);
  const payer = newSession(c),
    receiver = newSession(c);
  const from = accountFor(payer).address,
    to = accountFor(receiver).address;
  const persist = (s: Session) => () =>
    save(`.local/boundary-${accountFor(s).address}.json`, s);
  const app = (s: Session) => payments(c, s, persist(s), () => {});
  for (const s of [payer, receiver]) {
    await fund(accountFor(s).address);
    await app(s).setup();
  }
  // Materialize a coin owned by the other wallet without changing its total.
  await transact(
    c,
    receiver,
    persist(receiver),
    () => {},
    "owned-coin",
    async () => {
      const tx = new Transaction();
      tx.transferObjects(
        [await paymentCoin(c, tx, to, 1n)],
        tx.pure.address(to),
      );
      return tx;
    },
  );
  const type = coinType(c);
  const [foreign] = (await client.listCoins({ owner: to, coinType: type }))
    .objects;
  expect(foreign?.balance).toBe("1");
  const owner = (await client.getObject({ objectId: c.app })).object.owner;
  if (owner.$kind !== "Shared") throw new Error("Expected a shared App");
  const { referenceGasPrice, epoch } = (await client.getCurrentSystemState())
    .systemState;
  const sendKey = operationId(),
    requestKey = operationId();
  // Resolve every input explicitly. SDK auto-resolution simulates the transaction
  // and would reject the intended failure before it reaches the validator.
  async function submit(
    action: "send" | "approve" | "register",
    amount: bigint | "foreign" = 0n,
  ) {
    const tx = new Transaction();
    tx.setSender(from);
    tx.setGasPrice(referenceGasPrice);
    tx.setGasBudget(20_000_000);
    const [gas] = (await client.listCoins({ owner: from })).objects;
    tx.setGasPayment(gas ? [gas] : []);
    tx.setExpiration({
      ValidDuring: {
        minEpoch: epoch,
        maxEpoch: String(BigInt(epoch) + 1n),
        chain: c.chainIdentifier,
        minTimestamp: null,
        maxTimestamp: null,
        nonce: crypto.getRandomValues(new Uint32Array(1))[0]!,
      },
    });
    const shared = tx.sharedObjectRef({
      objectId: c.app,
      initialSharedVersion: owner.Shared!.initialSharedVersion,
      mutable: true,
    });
    const args =
      action === "register"
        ? [shared]
        : [
            shared,
            tx.pure.address(to),
            tx.pure.vector(
              "u8",
              fromHex(action === "send" ? sendKey : requestKey),
            ),
            amount === "foreign"
              ? tx.objectRef(foreign!)
              : tx.moveCall({
                  target: "0x2::coin::redeem_funds",
                  typeArguments: [type],
                  arguments: [tx.withdrawal({ amount, type })],
                }),
          ];
    tx.moveCall({
      target: `${c.package}::paymvc::${action}`,
      typeArguments: [type],
      arguments: args,
    });
    const bytes = await tx.build();
    const signed = await signerFor(payer).signTransaction(bytes);
    save(`.local/boundary-${from}-${action}-${amount}.json`, signed);
    const result = await client.executeTransaction({
      transaction: bytes,
      signatures: [signed.signature],
    });
    if (result.$kind !== "FailedTransaction")
      throw new Error("Invalid transaction succeeded.");
    await client.waitForTransaction({
      digest: result.FailedTransaction.digest,
    });
    return result.FailedTransaction.status.error;
  }
  const state = () =>
    Promise.all([readDashboard(c, payer), readDashboard(c, receiver)]);
  const initial = await state();
  for (const dashboard of initial)
    expect(dashboard).toEqual({ balance: 100n, count: 0n, entries: [] });
  await expect(submit("send", "foreign")).rejects.toThrow(
    /owned by|owner|signer/i,
  );
  expect(await state()).toEqual(initial);
  expect(await readEntry(c, from, sendKey)).toBeNull();
  await expect(submit("send", 101n)).rejects.toThrow(/insufficient|balance/i);
  expect(await state()).toEqual(initial);
  expect(await readEntry(c, from, sendKey)).toBeNull();
  await app(receiver).execute({
    action: "request",
    amount: "101",
    operation: requestKey,
    id: "",
    recipient: from,
  });
  const pending = await state();
  for (const dashboard of pending)
    expect(dashboard).toMatchObject({
      balance: 100n,
      count: 1n,
      entries: [
        { id: entryId(to, requestKey), state: "Pending", amount: 101n },
      ],
    });
  await expect(submit("approve", 101n)).rejects.toThrow(
    /insufficient|balance/i,
  );
  expect(await state()).toEqual(pending);
  const abort = (code: string) => ({
    $kind: "MoveAbort",
    MoveAbort: { abortCode: code, location: { module: "paymvc" } },
  });
  expect(await submit("approve", 100n)).toMatchObject(abort("4"));
  expect(await state()).toEqual(pending);
  await app(payer).execute({
    action: "send",
    amount: "7",
    operation: sendKey,
    id: "",
    recipient: to,
  });
  const paid = await state();
  expect(paid.map((d) => d.balance)).toEqual([93n, 107n]);
  for (const dashboard of paid)
    expect(dashboard).toMatchObject({
      count: 2n,
      entries: [
        { id: entryId(from, sendKey), amount: 7n, state: "Paid" },
        ...pending[0].entries,
      ],
    });
  expect(await submit("register")).toMatchObject(abort("1"));
  expect(await state()).toEqual(paid);
  const contacts: string[] = [];
  let cursor: bigint | undefined = 0n;
  while (cursor !== undefined) {
    const page = await readContacts(c, receiver, cursor);
    contacts.push(...page.addresses);
    cursor = page.next;
  }
  expect(contacts.filter((address) => address === from)).toHaveLength(1);
  expect(await submit("send", 7n)).toMatchObject(abort("6"));
  expect(await state()).toEqual(paid);
  expect(await readEntry(c, from, sendKey)).toEqual(paid[0].entries[0]);
});

test("insufficient credits cannot send or settle a pending request", async () => {
  test.skip(live, "Additional fixtures use the local faucet.");
  const c = config();
  const a = newSession(c),
    b = newSession(c);
  const app = (s: Session) =>
    payments(
      c,
      s,
      () => save(`.local/insufficient-${accountFor(s).address}.json`, s),
      () => {},
    );
  for (const s of [a, b]) {
    await fund(accountFor(s).address);
    await app(s).setup();
  }
  const intent = {
    amount: "101",
    recipient: accountFor(b).address,
    operation: operationId(),
    id: "",
  };
  await expect(app(a).execute({ ...intent, action: "send" })).rejects.toThrow(
    "Not enough demo credits",
  );
  expect((await readDashboard(c, a)).count).toBe(0n);
  await app(a).execute({ ...intent, action: "request" });
  const pending = await readDashboard(c, b);
  expect(pending.entries).toMatchObject([{ amount: 101n, state: "Pending" }]);
  const response = {
    recipient: accountFor(a).address,
    amount: "101",
    id: pending.entries[0]!.id,
    operation: operationId(),
  };
  await expect(
    app(b).execute({ ...response, action: "approve" }),
  ).rejects.toThrow("Not enough demo credits");
  expect(await readDashboard(c, b)).toEqual(pending);
  expect(await readDashboard(c, a)).toEqual(pending);
  expect(Object.keys(b.journal)).toEqual(["setup:register"]);
  await app(b).execute({
    ...response,
    action: "decline",
    operation: operationId(),
  });
  expect((await readDashboard(c, a)).entries).toMatchObject([
    { id: response.id, state: "Declined" },
  ]);
});

test("native address-balance credits remain spendable", async () => {
  test.skip(live, "Additional fixtures use the local faucet.");
  const c = config();
  const a = newSession(c),
    b = newSession(c);
  const owner = accountFor(a).address;
  for (const s of [a, b]) {
    await fund(accountFor(s).address);
    await payments(
      c,
      s,
      () => save(`.local/address-balance-${accountFor(s).address}.json`, s),
      () => {},
    ).setup();
  }
  const persist = () => save(".local/address-balance-payment.json", a);
  await transact(
    c,
    a,
    persist,
    () => {},
    "deposit",
    async () => {
      const tx = new Transaction();
      tx.moveCall({
        target: "0x2::coin::send_funds",
        typeArguments: [coinType(c)],
        arguments: [
          await paymentCoin(c, tx, owner, 100n),
          tx.pure.address(owner),
        ],
      });
      return tx;
    },
  );
  expect(
    (await server(c).getBalance({ owner, coinType: coinType(c) })).balance
      .addressBalance,
  ).toBe("100");
  await payments(c, a, persist, () => {}).execute({
    action: "send",
    recipient: accountFor(b).address,
    amount: "7",
    id: "",
    operation: "1".repeat(64),
  });
  expect(
    (await server(c).getBalance({ owner, coinType: coinType(c) })).balance
      .balance,
  ).toBe("93");
});

test("directory pages, contact entry, and accessible light/dark layout", async ({
  page,
}) => {
  test.skip(live, "Additional fixture registrations use the local faucet.");
  const c = config();
  for (let i = 0; i < 7; i++) {
    const s = newSession(c);
    await fund(accountFor(s).address);
    const path = `.local/contact-${i}.json`;
    await payments(
      c,
      s,
      () => save(path, s),
      () => {},
    ).setup();
  }
  const owner = await start(page);
  const directory = page.getByRole("region", { name: "Your contacts" });
  const contacts = directory.getByRole("button", { name: /^Send to / });
  await expect(contacts).toHaveCount(5);
  const more = directory.getByRole("button", { name: "Load more contacts" });
  const views = "**/sui.rpc.v2.TransactionExecutionService/SimulateTransaction";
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
  expect(values).not.toContain(owner);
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

test("registration retains signed evidence after unavailable broadcast", async ({
  page,
}) => {
  test.skip(live, "Failure injection is local only.");
  const c = config();
  await create(page);
  let blocked = true;
  await page.route(
    "**/sui.rpc.v2.TransactionExecutionService/ExecuteTransaction",
    async (route) => {
      if (blocked) await route.abort();
      else await route.continue();
    },
  );
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  const hash = await page.evaluate(
    (key) =>
      Object.values(
        JSON.parse(localStorage.getItem(key)!).journal as Record<
          string,
          { hash: string }
        >,
      )[0]!.hash,
    deploymentKey(c),
  );
  await page.reload();
  blocked = false;
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(
    await page.evaluate(
      (key) =>
        Object.values(
          JSON.parse(localStorage.getItem(key)!).journal as Record<
            string,
            { hash: string }
          >,
        )[0]!.hash,
      deploymentKey(c),
    ),
  ).toBe(hash);
});

test("lost registration acknowledgement reconciles saved evidence", async ({
  page,
}) => {
  test.skip(live, "Failure injection is local only.");
  const c = config();
  await create(page);
  let broadcasts = 0;
  await page.route(
    "**/sui.rpc.v2.TransactionExecutionService/ExecuteTransaction",
    async (route) => {
      broadcasts++;
      await route.fetch();
      await route.abort();
    },
  );
  await page.getByRole("button", { name: "Start demo", exact: true }).click();
  await expect(page.getByTestId("balance")).toHaveText("100");
  expect(broadcasts).toBe(1);
  expect(
    await page.evaluate((key) => {
      const records = Object.values(
        JSON.parse(localStorage.getItem(key)!).journal,
      ) as { confirmed: boolean }[];
      return (
        records.length === 1 && records.every((record) => record.confirmed)
      );
    }, deploymentKey(c)),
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
  await context.route(
    "**/sui.rpc.v2.TransactionExecutionService/ExecuteTransaction",
    async (route) => {
      broadcasts++;
      await route.fetch();
      await route.abort();
    },
  );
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

test("second tab cannot write", async ({ page, context }) => {
  test.skip(live, "Local development server check.");
  await start(page);
  const second = await context.newPage();
  await second.goto("/");
  await expect(
    second.getByText("Read-only tab", { exact: true }),
  ).toBeVisible();
  await expect(
    second.getByRole("button", { name: "Send", exact: true }),
  ).toBeDisabled();
  await second.close();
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
