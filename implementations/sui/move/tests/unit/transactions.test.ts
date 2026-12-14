import { beforeEach, expect, it, vi } from "vitest";
import { Transaction, TransactionDataBuilder } from "@mysten/sui/transactions";
import { TransactionError } from "@mysten/sui/client";
import { bcs } from "@mysten/sui/bcs";
import { payments, readContacts } from "../../src/chain/payments";
import { hasContact } from "../../scripts/directory";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import { newSession, signerFor, accountFor } from "../../src/chain/session";
import type { Deployment } from "../../src/chain/config";
import {
  transact,
  UnknownOutcome,
  ExpiredTransaction,
  RevertedTransaction,
  RejectedTransaction,
} from "../../src/chain/transactions";

const client = vi.hoisted(() => ({
  simulateTransaction: vi.fn(),
  getChainIdentifier: vi.fn(),
  getObject: vi.fn(),
  stateService: { getCoinInfo: vi.fn() },
  getTransaction: vi.fn(),
  executeTransaction: vi.fn(),
  waitForTransaction: vi.fn(),
  ledgerService: { getServiceInfo: vi.fn() },
}));
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: () => client,
}));
const config: Deployment = {
  network: "testnet",
  rpcUrl: "https://fullnode.testnet.sui.io:443",
  chainIdentifier: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD",
  package: normalizeSuiAddress("1"),
  app: normalizeSuiAddress("2"),
  packageDigest: "test",
  immutableDigest: "publish",
  faucetUrl: "https://faucet.sui.io/",
};
async function saved() {
  const session = newSession(config);
  const tx = new Transaction();
  tx.setSender(accountFor(session).address);
  tx.setGasPrice(1);
  tx.setGasBudget(1000);
  tx.setGasPayment([]);
  tx.setExpiration({
    ValidDuring: {
      minEpoch: "1",
      maxEpoch: "2",
      minTimestamp: null,
      maxTimestamp: null,
      chain: config.chainIdentifier,
      nonce: 1,
    },
  });
  const bytes = await tx.build();
  const signed = await signerFor(session).signTransaction(bytes);
  session.journal.payment = {
    raw: signed.bytes,
    signature: signed.signature,
    hash: TransactionDataBuilder.getDigestFromBytes(bytes),
    epoch: "2",
    checkpoint: "10",
    confirmed: false,
  };
  return session;
}
beforeEach(() => {
  vi.resetAllMocks();
  client.getTransaction.mockRejectedValue(
    new TransactionError("notFound", "test"),
  );
  at(2n, 0n);
  client.executeTransaction.mockResolvedValue({ $kind: "Transaction" });
  client.waitForTransaction.mockResolvedValue({ $kind: "Transaction" });
});
/** The node's epoch and its oldest retained checkpoint, from one service read. */
const at = (epoch: bigint, lowestAvailableCheckpoint = 0n) =>
  client.ledgerService.getServiceInfo.mockResolvedValue({
    response: { epoch, lowestAvailableCheckpoint },
  });
it("rebroadcasts the saved bytes without rebuilding, after persistence", async () => {
  const s = await saved();
  const build = vi.fn();
  const persist = vi.fn();
  await transact(config, s, persist, () => {}, "payment", build);
  expect(build).not.toHaveBeenCalled();
  expect(client.executeTransaction).toHaveBeenCalledOnce();
  expect(persist.mock.invocationCallOrder[0]).toBeLessThan(
    client.executeTransaction.mock.invocationCallOrder[0]!,
  );
  expect(s.journal.payment?.confirmed).toBe(true);
});
it("does not broadcast when storage fails", async () => {
  const s = await saved();
  await expect(
    transact(
      config,
      s,
      () => {
        throw new Error("quota");
      },
      () => {},
      "payment",
      vi.fn(),
    ),
  ).rejects.toThrow("quota");
  expect(client.executeTransaction).not.toHaveBeenCalled();
  expect(s.journal.payment).toBeDefined();
});
it("retains evidence after an uncertain broadcast", async () => {
  const s = await saved();
  const evidence = { ...s.journal.payment };
  client.executeTransaction.mockRejectedValue(new Error("connection lost"));
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.payment).toEqual(evidence);
});
it("does not rebroadcast after a failed lookup", async () => {
  const s = await saved();
  client.getTransaction.mockRejectedValue(new Error("offline"));
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.executeTransaction).not.toHaveBeenCalled();
});
it("without a state check, requires retained history before declaring expiry", async () => {
  const s = await saved();
  at(3n, 11n);
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.payment).toBeDefined();
  expect(client.executeTransaction).not.toHaveBeenCalled();
});
it("keeps evidence even after two absent digest reads without state proof", async () => {
  const s = await saved();
  at(3n);
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.getTransaction).toHaveBeenCalledTimes(2);
  expect(s.journal.payment?.confirmed).toBe(false);
});
it("keeps a transaction whose effect is on chain when history no longer has it", async () => {
  const s = await saved();
  at(3n, 11n);
  const persist = vi.fn();
  // The node reports "not found", but the state shows the payment happened.
  const hash = await transact(
    config,
    s,
    persist,
    () => {},
    "payment",
    vi.fn(),
    async () => false,
  );
  expect(hash).toBe(s.journal.payment!.hash);
  expect(s.journal.payment!.confirmed).toBe(true);
});
it("proves expiry from state when history no longer has the transaction", async () => {
  const s = await saved();
  at(3n, 11n);
  await expect(
    transact(
      config,
      s,
      vi.fn(),
      () => {},
      "payment",
      vi.fn(),
      async () => true,
    ),
  ).rejects.toBeInstanceOf(ExpiredTransaction);
  expect(s.journal.payment).toBeUndefined();
});
it("keeps the transaction unconfirmed when the state read fails", async () => {
  const s = await saved();
  at(3n);
  const absent = async () => {
    throw new Error("429 Too Many Requests");
  };
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn(), absent),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.payment!.confirmed).toBe(false);
});
function simulation(epoch: string | null, ...values: Uint8Array[]) {
  return {
    $kind: "Transaction",
    Transaction: { epoch },
    commandResults: values.map((bcs) => ({ returnValues: [{ bcs }] })),
  };
}

function mockDeployment() {
  client.getChainIdentifier.mockResolvedValue(config);
  client.getObject.mockImplementation(async ({ objectId }) => ({
    object:
      objectId === config.package
        ? { digest: config.packageDigest }
        : {
            type: `${config.package}::paymvc::App<${config.package}::credits::CREDITS>`,
            owner: { $kind: "Shared" },
          },
  }));
  client.stateService.getCoinInfo.mockResolvedValue({
    response: { metadata: { decimals: 0, metadataCapState: 3 } },
  });
}
function encodedEntry(from: string, to: string, kind: number, state: number) {
  // Some(Entry) for operation 0x11…11, amount 1.
  return bcs
    .tuple([
      bcs.u8(),
      bcs.Address,
      bcs.Address,
      bcs.byteVector(),
      bcs.u64(),
      bcs.u8(),
      bcs.u8(),
    ])
    .serialize([1, from, to, new Uint8Array(32).fill(17), 1n, kind, state])
    .toBytes();
}

it.each([
  ["approve", 2, "declined"],
  ["decline", 1, "paid"],
] as const)(
  "does not retry %s after the opposite response commits",
  async (action, state, expected) => {
    mockDeployment();
    const s = await saved();
    const recipient = normalizeSuiAddress("3");
    const intent = {
      action,
      recipient,
      amount: "1",
      id: `${recipient}:${"1".repeat(64)}`,
      operation: "2".repeat(64),
    };
    s.intent = intent;
    s.journal[`${intent.operation}:${action}`] = s.journal.payment!;
    delete s.journal.payment;
    client.simulateTransaction.mockResolvedValueOnce(
      simulation("3", encodedEntry(recipient, accountFor(s).address, 1, state)),
    );
    const persist = vi.fn();
    await expect(
      payments(config, s, persist, vi.fn()).execute(intent),
    ).rejects.toThrow(`was ${expected}`);
    expect(s.intent).toBeNull();
    expect(s.journal).toEqual({});
    expect(persist).toHaveBeenCalledOnce();
    expect(client.executeTransaction).not.toHaveBeenCalled();
  },
);

it.each(["2", null, "3"])(
  "checks the payment simulation epoch (%s) before releasing signed evidence",
  async (epoch) => {
    const s = await saved();
    const intent = {
      action: "send",
      amount: "1",
      operation: "1".repeat(64),
      recipient: normalizeSuiAddress("3"),
      id: "",
    } as const;
    const label = `${intent.operation}:send`;
    s.journal[label] = s.journal.payment!;
    delete s.journal.payment;
    const evidence = { ...s.journal[label] };
    at(3n);
    mockDeployment();
    const missing = Uint8Array.of(0);
    const member = Uint8Array.of(1);
    client.simulateTransaction
      .mockResolvedValueOnce(simulation("2", missing))
      .mockResolvedValueOnce(simulation("2", member, member))
      .mockResolvedValueOnce(simulation(epoch, missing));
    const app = payments(config, s, vi.fn(), vi.fn());
    await expect(app.execute(intent)).rejects.toBeInstanceOf(
      epoch === "3" ? ExpiredTransaction : UnknownOutcome,
    );
    expect(client.simulateTransaction.mock.calls[2]![0].include.effects).toBe(
      true,
    );
    expect(client.executeTransaction).not.toHaveBeenCalled();
    if (epoch === "3") {
      expect(s.journal[label]).toBeUndefined();
    } else {
      expect(s.journal[label]).toEqual(evidence);
      // The payment landed at the boundary. A current read finds its durable entry.
      const entry = encodedEntry(accountFor(s).address, intent.recipient, 0, 1);
      client.simulateTransaction.mockResolvedValueOnce(simulation("3", entry));
      await app.execute(intent);
      expect(s.journal[label]).toEqual({ ...evidence, confirmed: true });
      expect(client.executeTransaction).not.toHaveBeenCalled();
    }
  },
);

function directoryPage(directory: string[], start: number) {
  client.simulateTransaction.mockResolvedValueOnce(
    simulation(
      "3",
      bcs.u64().serialize(directory.length).toBytes(),
      bcs
        .vector(bcs.Address)
        .serialize(directory.slice(start, start + 6))
        .toBytes(),
    ),
  );
}
it.each([5, 10])(
  "consumes self after %i contacts without skipping a new registration",
  async (n) => {
    const s = newSession(config);
    const others = Array.from({ length: n }, (_, i) =>
      normalizeSuiAddress(String(i + 1)),
    );
    const directory = [...others, accountFor(s).address];
    const start = n - 5;
    if (start) {
      directoryPage(directory, 0);
      expect((await readContacts(config, s, 0n)).next).toBe(BigInt(start));
    }
    directoryPage(directory, start);
    expect(await readContacts(config, s, BigInt(start))).toEqual({
      addresses: others.slice(-5),
      next: undefined,
    });
    const newcomer = normalizeSuiAddress("99");
    directory.push(newcomer);
    directoryPage(directory, start);
    const page = await readContacts(config, s, BigInt(start));
    expect(page.next).toBe(BigInt(n + 1));
    directoryPage(directory, n + 1);
    expect(await readContacts(config, s, page.next!)).toEqual({
      addresses: [newcomer],
      next: undefined,
    });
  },
);
it("finds both live users after seven existing registrations", async () => {
  const a = newSession(config),
    b = newSession(config);
  const directory = [
    ...Array.from({ length: 7 }, (_, i) => normalizeSuiAddress(String(i + 1))),
    accountFor(a).address,
    accountFor(b).address,
  ];
  for (const [user, other] of [
    [a, b],
    [b, a],
  ] as const) {
    directoryPage(directory, 0);
    directoryPage(directory, 5);
    expect(await hasContact(config, user, accountFor(other).address)).toBe(
      true,
    );
  }
});

it("accepts a transaction found at the expiry boundary", async () => {
  const s = await saved();
  at(3n);
  client.getTransaction
    .mockRejectedValueOnce(new TransactionError("notFound", "test"))
    .mockResolvedValueOnce({ $kind: "Transaction" });
  await transact(config, s, vi.fn(), () => {}, "payment", vi.fn());
  expect(s.journal.payment?.confirmed).toBe(true);
  expect(client.executeTransaction).not.toHaveBeenCalled();
});
it("releases a definitively failed transaction for explicit retry", async () => {
  const s = await saved();
  client.getTransaction.mockResolvedValue({ $kind: "FailedTransaction" });
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(RevertedTransaction);
  expect(s.journal.payment).toBeUndefined();
  expect(client.executeTransaction).not.toHaveBeenCalled();
});
it("releases bytes the network rejects permanently", async () => {
  const s = await saved();
  const persist = vi.fn();
  client.executeTransaction.mockRejectedValue(
    Object.assign(
      new Error("Transaction chain ID a does not match network chain ID b."),
      { code: "INVALID_ARGUMENT" },
    ),
  );
  const result = transact(config, s, persist, () => {}, "payment", vi.fn());
  await expect(result).rejects.toBeInstanceOf(RejectedTransaction);
  await expect(result).rejects.toBeInstanceOf(RevertedTransaction);
  expect(s.journal.payment).toBeUndefined();
  expect(persist).toHaveBeenCalledTimes(2);
});
it.each([
  "Transaction Expired",
  "Transaction needs to be rebuilt because object 0x1 version 4 is unavailable for consumption, current version: 5",
  "Could not find the referenced object 0x1",
])("keeps evidence after a rejection that can change: %s", async (text) => {
  const s = await saved();
  const evidence = { ...s.journal.payment };
  client.executeTransaction.mockRejectedValue(
    Object.assign(new Error(text), { code: "INVALID_ARGUMENT" }),
  );
  await expect(
    transact(config, s, vi.fn(), () => {}, "payment", vi.fn()),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.payment).toEqual(evidence);
});

it("reports a failed epoch and history read as an unknown outcome", async () => {
  const s = await saved();
  client.ledgerService.getServiceInfo.mockRejectedValue(new Error("503"));
  await expect(
    transact(
      config,
      s,
      vi.fn(),
      () => {},
      "payment",
      vi.fn(),
      async () => true,
    ),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.payment).toBeDefined();
});
