import { beforeEach, expect, it, vi } from "vitest";
import {
  HttpRequestError,
  keccak256,
  parseTransaction,
  TransactionReceiptNotFoundError,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { newSession, type Session } from "../../src/chain/session";
import { parseDeployment } from "../../src/chain/config";
import {
  minedHash,
  RevertedTransaction,
  ReplacedTransaction,
  transact,
  UnknownOutcome,
  BroadcastUnavailable,
} from "../../src/chain/transactions";

const mocks = vi.hoisted(() => ({
  receipt: vi.fn(),
  broadcast: vi.fn(),
  wait: vi.fn(),
  pending: vi.fn(),
  count: vi.fn(),
  block: vi.fn(),
  fees: vi.fn(),
}));
vi.mock("../../src/chain/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/chain/config")>()),
  publicClient: () => ({
    getTransactionReceipt: mocks.receipt,
    sendRawTransaction: mocks.broadcast,
    waitForTransactionReceipt: mocks.wait,
    getTransaction: mocks.pending,
    getTransactionCount: mocks.count,
    getBlock: mocks.block,
    estimateFeesPerGas: mocks.fees,
  }),
}));
const config = parseDeployment({
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:8545",
  address: `0x${"1".repeat(40)}`,
  token: `0x${"2".repeat(40)}`,
  deploymentBlock: "1",
  codeHash: `0x${"4".repeat(64)}`,
  faucetUrl: "https://example.com",
});
const NONCE = 5;
/** What viem throws when a node has no receipt for a hash. */
const noReceipt = () =>
  new TransactionReceiptNotFoundError({ hash: `0x${"0".repeat(64)}` });
let session: Session;
let raw: Hex;
let hash: Hex;
const success = (transactionHash: Hex = hash) => ({
  status: "success",
  transactionHash,
});
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.pending.mockRejectedValue(new Error("Not found"));
  mocks.receipt.mockRejectedValue(noReceipt());
  mocks.count.mockResolvedValue(NONCE);
  mocks.block.mockImplementation(async () => ({
    baseFeePerGas: 1n,
    number: 20n,
    transactions: [
      {
        from: privateKeyToAccount(session.key).address,
        nonce: NONCE,
        hash: `0x${"9".repeat(64)}`,
      },
    ],
  }));
  // The saved fees match the current estimate, so a retry keeps the saved bytes.
  mocks.fees.mockResolvedValue({ maxFeePerGas: 10n, maxPriorityFeePerGas: 1n });
  session = newSession(config);
  raw = await privateKeyToAccount(session.key).signTransaction({
    chainId: config.chainId,
    type: "eip1559",
    to: config.address,
    nonce: NONCE,
    gas: 100_000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  });
  hash = keccak256(raw);
  session.journal.send = { raw, hash, confirmed: false };
});
const run = (persist = () => {}) =>
  transact(
    config,
    session,
    persist,
    () => {},
    "send",
    config.address,
    "0x",
    0n,
    { allowReprice: true },
  );

it("stops before all RPC calls when saving evidence fails", async () => {
  await expect(
    run(() => {
      throw new Error("Storage unavailable");
    }),
  ).rejects.toThrow("Storage unavailable");
  expect(mocks.receipt).not.toHaveBeenCalled();
  expect(mocks.broadcast).not.toHaveBeenCalled();
});
it("retries the original signed bytes and reconciles a mined result", async () => {
  const persist = vi.fn();
  mocks.receipt
    .mockRejectedValueOnce(noReceipt())
    .mockResolvedValueOnce(success());
  mocks.broadcast.mockImplementation(async ({ serializedTransaction }) => {
    expect(persist).toHaveBeenCalled();
    expect(serializedTransaction).toBe(raw);
  });
  await run(persist);
  expect(session.journal.send!.confirmed).toBe(true);
  expect(mocks.broadcast).toHaveBeenCalledTimes(1);
});
it("retains unknown evidence and reconciles without a second broadcast", async () => {
  mocks.wait.mockRejectedValue(new Error("Timeout"));
  mocks.broadcast.mockResolvedValue(hash);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send!.raw).toBe(raw);
  mocks.receipt.mockResolvedValue(success());
  await run();
  expect(mocks.broadcast).toHaveBeenCalledTimes(1);
  expect(session.journal.send!.confirmed).toBe(true);
});
it("permits a new attempt only after a confirmed revert", async () => {
  mocks.receipt.mockResolvedValue({
    status: "reverted",
    transactionHash: hash,
  });
  await expect(run()).rejects.toBeInstanceOf(RevertedTransaction);
  expect(session.journal.send).toBeUndefined();
  expect(mocks.broadcast).not.toHaveBeenCalled();
});

it("reports a failed broadcast promptly and retries the exact saved bytes", async () => {
  mocks.broadcast.mockRejectedValueOnce(new Error("RPC unavailable"));
  await expect(run()).rejects.toBeInstanceOf(BroadcastUnavailable);
  expect(mocks.wait).not.toHaveBeenCalled();
  expect(session.journal.send!.raw).toBe(raw);
  mocks.wait.mockResolvedValue(success());
  await run();
  expect(
    mocks.broadcast.mock.calls.map(
      ([request]) => request.serializedTransaction,
    ),
  ).toEqual([raw, raw]);
  expect(session.journal.send!.confirmed).toBe(true);
});

it("accepts a confirmed receipt even if broadcast returned an error", async () => {
  mocks.receipt
    .mockRejectedValueOnce(noReceipt())
    .mockResolvedValueOnce(success());
  mocks.broadcast.mockRejectedValue(new Error("Already known"));
  await run();
  expect(session.journal.send!.confirmed).toBe(true);
});

it("reports rate limits without exposing the RPC URL or signed bytes", async () => {
  mocks.broadcast.mockRejectedValue(
    new HttpRequestError({
      url: "https://example.com/private-key",
      status: 429,
      body: { params: [raw] },
    }),
  );
  await expect(run()).rejects.toThrow(
    "The RPC is busy. Progress saved. Please retry.",
  );
  expect(mocks.wait).not.toHaveBeenCalled();
  expect(session.journal.send!.confirmed).toBe(false);
});

it("waits for a transaction that is still pending after a timeout", async () => {
  mocks.broadcast.mockRejectedValue(new Error("already known"));
  mocks.pending.mockResolvedValue({ hash });
  mocks.wait.mockResolvedValue(success());
  await run();
  expect(mocks.wait).toHaveBeenCalledTimes(1);
  expect(session.journal.send!.confirmed).toBe(true);
});

it("allows a new attempt once another transaction has used the nonce", async () => {
  mocks.broadcast.mockRejectedValue(new Error("nonce too low"));
  mocks.count.mockResolvedValue(NONCE + 1);
  await expect(run()).rejects.toBeInstanceOf(ReplacedTransaction);
  expect(session.journal.send).toBeUndefined();
  // Replacement needs the nonce used at a finalized block, not only at the latest one.
  expect(mocks.block).toHaveBeenCalledWith(
    expect.objectContaining({ blockTag: "finalized" }),
  );
});

it("keeps a confirmed attempt if the effect is stale and receipt history is unavailable", async () => {
  session.journal.send!.confirmed = true;
  mocks.count.mockResolvedValue(NONCE + 1);
  mocks.block.mockRejectedValue(new Error("History unavailable"));
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send).toEqual({ raw, hash, confirmed: true });
  expect(mocks.broadcast).not.toHaveBeenCalled();
});

it("recognizes a finalized replacement after losing a confirmed receipt", async () => {
  session.journal.send!.confirmed = true;
  mocks.count.mockResolvedValue(NONCE + 1);
  const noEffect = vi.fn().mockResolvedValue(true);
  await expect(
    transact(
      config,
      session,
      () => {},
      () => {},
      "send",
      config.address,
      "0x",
      0n,
      { noEffect },
    ),
  ).rejects.toBeInstanceOf(ReplacedTransaction);
  expect(noEffect).toHaveBeenCalledWith(20n);
  expect(session.journal.send).toBeUndefined();
  expect(mocks.broadcast).not.toHaveBeenCalled();
});

it("rebroadcasts the original after finality proves the mined block lost its effect and nonce", async () => {
  Object.assign(session.journal.send!, { confirmed: true, minedBlock: "19" });
  const noEffect = vi.fn().mockResolvedValue(true);
  mocks.wait.mockResolvedValue(success());
  await transact(
    config,
    session,
    () => {},
    () => {},
    "send",
    config.address,
    "0x",
    0n,
    { noEffect },
  );
  expect(noEffect).toHaveBeenCalledWith(20n);
  expect(mocks.broadcast).toHaveBeenCalledWith({ serializedTransaction: raw });
});

it("keeps the saved bytes while the nonce is used only in recent blocks", async () => {
  // A node can return no receipt for a mined transaction. Until the nonce is used at a
  // finalized block, the missing receipt proves nothing.
  mocks.broadcast.mockRejectedValue(new Error("nonce too low"));
  mocks.count.mockImplementation(async ({ blockNumber }) =>
    blockNumber === 20n ? NONCE : NONCE + 1,
  );
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send!.raw).toBe(raw);
});

it("keeps the saved bytes while the nonce is unused", async () => {
  mocks.broadcast.mockRejectedValue(new Error("RPC unavailable"));
  await expect(run()).rejects.toBeInstanceOf(BroadcastUnavailable);
  expect(session.journal.send!.raw).toBe(raw);
});

it("keeps the saved bytes when a second check finds them mined", async () => {
  mocks.count.mockResolvedValue(NONCE + 1);
  mocks.receipt.mockRejectedValueOnce(noReceipt()).mockResolvedValue(success());
  await run();
  expect(session.journal.send!.confirmed).toBe(true);
  expect(mocks.broadcast).not.toHaveBeenCalled();
});

it("keeps a used-nonce transaction when receipt reads fail", async () => {
  // The transaction was mined, so the nonce passed it, but the RPC rate-limits receipts.
  mocks.count.mockResolvedValue(NONCE + 1);
  mocks.receipt.mockRejectedValue(
    new HttpRequestError({ url: config.rpcUrl, status: 429 }),
  );
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send!.raw).toBe(raw);
  // Once the receipt is readable, the same record confirms it.
  mocks.receipt.mockResolvedValue(success());
  await run();
  expect(session.journal.send!.confirmed).toBe(true);
  expect(mocks.broadcast).not.toHaveBeenCalled();
});

it("does not accept a receipt for another transaction", async () => {
  mocks.broadcast.mockResolvedValue(hash);
  mocks.wait.mockResolvedValue(success(`0x${"9".repeat(64)}`));
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send!.confirmed).toBe(false);
  mocks.count.mockResolvedValue(NONCE + 1);
  await expect(run()).rejects.toBeInstanceOf(ReplacedTransaction);
});

it("signs a higher-fee version when the priority fee is below the current estimate", async () => {
  mocks.fees.mockResolvedValue({ maxFeePerGas: 10n, maxPriorityFeePerGas: 3n });
  mocks.wait.mockImplementation(async () => success(hash));
  await run();
  const next = parseTransaction(session.journal.send!.raw);
  expect(next.nonce).toBe(NONCE);
  expect(next.maxPriorityFeePerGas).toBe(3n);
  expect(next.maxFeePerGas).toBe(12n);
});

it("on Monad, waits again when a dropped proposal moved the receipt to a later block", async () => {
  const monad = { ...config, chainId: 10143 as const };
  mocks.receipt
    .mockResolvedValueOnce({ ...success(), blockNumber: 10n })
    .mockResolvedValue({ ...success(), blockNumber: 12n });
  mocks.block
    .mockResolvedValueOnce({ number: 10n })
    .mockResolvedValueOnce({ number: 12n });
  await transact(
    monad,
    session,
    () => {},
    () => {},
    "send",
    config.address,
  );
  expect(mocks.block).toHaveBeenCalledTimes(2);
  expect(session.journal.send!.confirmed).toBe(true);
});

it("on Monad, counts a receipt only once the safe block includes it", async () => {
  const monad = { ...config, chainId: 10143 as const };
  mocks.receipt.mockResolvedValue({ ...success(), blockNumber: 10n });
  mocks.block
    .mockResolvedValueOnce({ number: 9n })
    .mockResolvedValueOnce({ number: 10n });
  await transact(
    monad,
    session,
    () => {},
    () => {},
    "send",
    config.address,
  );
  expect(mocks.block).toHaveBeenCalledWith({ blockTag: "safe" });
  expect(mocks.block).toHaveBeenCalledTimes(2);
  expect(session.journal.send!.confirmed).toBe(true);
});

it("signs a higher-fee version with the same nonce when the fee cap is too low", async () => {
  mocks.block.mockResolvedValue({ baseFeePerGas: 50n });
  mocks.fees.mockResolvedValue({
    maxFeePerGas: 120n,
    maxPriorityFeePerGas: 2n,
  });
  const persisted: string[] = [];
  mocks.broadcast.mockImplementation(async () => {
    expect(persisted.at(-1)).toBe(session.journal.send!.raw);
  });
  mocks.wait.mockImplementation(async () => success(hash));
  await run(() => persisted.push(session.journal.send!.raw));
  const record = session.journal.send!;
  const next = parseTransaction(record.raw);
  expect(next.nonce).toBe(NONCE);
  expect(next.maxFeePerGas).toBe(120n);
  expect(next.maxPriorityFeePerGas).toBe(2n);
  expect(record.earlier).toEqual([hash]);
  // The first version was mined, and it counts as this operation's result.
  expect(record.confirmed).toBe(true);
  expect(record.minedHash).toBe(hash);
  expect(record.hash).not.toBe(hash);
  mocks.receipt.mockResolvedValueOnce(success());
  expect(await minedHash(config, [hash, record.hash, hash])).toBe(hash);
  await expect(minedHash(config, [record.hash])).rejects.toThrow(
    "Expected one",
  );
});

it("keeps evidence when the finalized nonce belongs to our own transaction without a receipt", async () => {
  mocks.count.mockResolvedValue(NONCE + 1);
  mocks.block.mockResolvedValue({
    number: 20n,
    transactions: [
      { from: privateKeyToAccount(session.key).address, nonce: NONCE, hash },
    ],
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(session.journal.send?.raw).toBe(raw);
});
it("does not reprice on a normal recheck", async () => {
  mocks.block.mockResolvedValue({ baseFeePerGas: 50n });
  mocks.wait.mockResolvedValue(success());
  await transact(
    config,
    session,
    () => {},
    () => {},
    "send",
    config.address,
  );
  expect(mocks.broadcast).toHaveBeenCalledWith({ serializedTransaction: raw });
});

it("requires absence of the effect at the finalized height even with a conflicting transaction", async () => {
  mocks.count.mockImplementation(async ({ blockNumber }) =>
    blockNumber === undefined || blockNumber >= 18n ? NONCE + 1 : NONCE,
  );
  const noEffect = vi.fn().mockResolvedValue(false);
  const resume = () =>
    transact(
      config,
      session,
      () => {},
      () => {},
      "send",
      config.address,
      "0x",
      0n,
      { noEffect },
    );
  await expect(resume()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(mocks.block).toHaveBeenCalledWith({
    blockNumber: 18n,
    includeTransactions: true,
  });
  expect(noEffect).toHaveBeenCalledWith(20n);
  expect(session.journal.send?.raw).toBe(raw);
  noEffect.mockResolvedValue(true);
  await expect(resume()).rejects.toBeInstanceOf(ReplacedTransaction);
  expect(session.journal.send).toBeUndefined();
});
