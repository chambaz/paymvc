import { beforeEach, expect, it, vi } from "vitest";
import {
  addressFromBase58,
  createSubmissionEvidence,
  fromHex0x,
  gasAmount,
  hashFromBase58,
  ThruputError,
  type WaitForTransactionReceiptOptions,
} from "@thruputchain/client";
import { deserializeSignedTransaction } from "@thruputchain/client/transaction";
import { networkHash } from "@thruputchain/protocol";
import type { Client } from "../../src/chain/config";
import { PayMVC } from "../../src/chain/generated/paymvc";
import { recheckOnce } from "../../../../../frontend/src/lib/recovery";
import { newSession, type Session } from "../../src/chain/session";
import {
  transact,
  resendable,
  UnknownOutcome,
  ResultPending,
  RevertedTransaction,
  ExpiredTransaction,
  BroadcastUnavailable,
  StorageFundingLow,
} from "../../src/chain/transactions";
import { config } from "./fixture";

let session: Session;
let durable = "";
const network = {
  networkHash: networkHash(hashFromBase58(config.networkHash)),
};
const client = {
  discovery: { network },
  network,
  getBalance: vi.fn(),
  getChainTip: vi.fn(),
  sendTransaction: vi.fn(),
  getTransactionReceipt: vi.fn(),
  getTransactionStatus: vi.fn(),
  waitForTransactionReceipt: vi.fn(),
};
const call = PayMVC.v0_1.register.invocation(
  addressFromBase58(config.address),
  gasAmount(1_000_000n),
);
const persist = () => {
  durable = JSON.stringify(session);
};
const effect = vi.fn();
const run = (save = persist) =>
  transact(
    config,
    session,
    save,
    () => {},
    "registration",
    client as unknown as Client,
    [call],
    effect,
  );
const receipt = (result: "return" | "abort") => ({
  blockHeight: 110n,
  execution:
    result === "return" ? { result } : { result, abortData: new Uint8Array() },
});
const saved = () => session.journal.registration;
/** The node admits the bytes it receives and returns their hash. */
const admit = async ({
  signedTransaction,
}: {
  signedTransaction: Uint8Array;
}) => ({
  admission: "accepted",
  transactionHash: createSubmissionEvidence(
    signedTransaction,
    hashFromBase58(config.networkHash),
  ).transactionHash,
});
/** The saved transaction's last block of validity. */
const expiry = () =>
  deserializeSignedTransaction(fromHex0x(saved()!.raw)).tx.uniquifier
    .block_expiry_height;
let now = 0;
/** The wait reports `statuses`, `step` ms apart, then times out. */
const observe = (statuses: unknown[], step = 2_500) =>
  client.waitForTransactionReceipt.mockImplementation(
    async (_hash: Uint8Array, options: WaitForTransactionReceiptOptions) => {
      for (const status of statuses) {
        now += step;
        options.onStatus?.(status as never);
      }
      throw new Error("timeout");
    },
  );

beforeEach(() => {
  vi.resetAllMocks();
  session = newSession(config);
  durable = "";
  effect.mockResolvedValue("matched");
  client.getChainTip.mockResolvedValue({ blockHeight: 100n });
  client.getTransactionReceipt.mockResolvedValue(null);
  client.getTransactionStatus.mockResolvedValue({ status: "unknown" });
  client.waitForTransactionReceipt.mockRejectedValue(new Error("timeout"));
  client.sendTransaction.mockImplementation(admit);
  now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
});

it("saves signed bytes before broadcast and resumes without replacing the transaction", async () => {
  client.sendTransaction.mockImplementation(async (request) => {
    expect(JSON.parse(durable).journal.registration).toBeDefined();
    return admit(request);
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  const before = saved()!.raw;
  client.getTransactionReceipt.mockResolvedValue(receipt("return"));
  await run();
  expect(saved()!.raw).toBe(before);
  expect(saved()!.confirmed).toBe(true);
  expect(session.stateHeight).toBe("110");
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("does not broadcast when durable storage fails", async () => {
  await expect(
    run(() => {
      throw new Error("storage failed");
    }),
  ).rejects.toThrow("storage failed");
  expect(client.sendTransaction).not.toHaveBeenCalled();
});

it("waits for a matching effect even after a successful receipt", async () => {
  client.waitForTransactionReceipt.mockResolvedValue(receipt("return"));
  effect.mockResolvedValueOnce("unknown");
  await expect(run()).rejects.toBeInstanceOf(ResultPending);
  expect(JSON.parse(durable).journal.registration).toMatchObject({
    blockHeight: "110",
    confirmed: false,
  });
  client.getTransactionReceipt.mockResolvedValue(receipt("return"));
  await run();
  expect(saved()?.confirmed).toBe(true);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("deletes a failed transaction so only an explicit retry signs a new one", async () => {
  client.waitForTransactionReceipt.mockResolvedValue(receipt("abort"));
  await expect(run()).rejects.toBeInstanceOf(RevertedTransaction);
  expect(saved()).toBeUndefined();
  expect(JSON.parse(durable).journal).toEqual({});
  await expect(run()).rejects.toBeInstanceOf(RevertedTransaction);
  expect(client.sendTransaction).toHaveBeenCalledTimes(2);
  const [first, second] = client.sendTransaction.mock.calls;
  expect(second).not.toEqual(first);
});

it("never signs again during the automatic recheck after a definitive failure", async () => {
  client.waitForTransactionReceipt.mockResolvedValue(receipt("abort"));
  await expect(
    recheckOnce(
      run,
      (error) =>
        error instanceof UnknownOutcome || error instanceof ResultPending,
      () => {},
      () => true,
    ),
  ).rejects.toBeInstanceOf(RevertedTransaction);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("requires an after-expiry absence proof before a new attempt", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getChainTip.mockResolvedValue({ blockHeight: 400n });
  effect.mockResolvedValue("absent");
  await expect(run()).rejects.toBeInstanceOf(ExpiredTransaction);
  expect(effect).toHaveBeenCalledWith(400n);
  expect(saved()).toBeUndefined();
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("confirms an expired transaction whose effect exists", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getChainTip.mockResolvedValue({ blockHeight: 400n });
  // The node has no receipt, but state after expiry shows the effect.
  await run();
  expect(effect).toHaveBeenCalledWith(400n);
  expect(saved()!.confirmed).toBe(true);
  expect(session.stateHeight).toBe("400");
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("resends the saved bytes when the node never saw them", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({ status: "unknown" });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  const [first, second] = client.sendTransaction.mock.calls;
  expect(second).toEqual(first);
});

it("reports a failed lookup as an unknown outcome", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionReceipt.mockRejectedValue(new Error("RPC down"));
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()).toBeDefined();
});

it("keeps a known commitment while the transaction can still land", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({
    status: "committed",
    blockHeight: 110n,
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()!.blockHeight).toBe("110");
  expect(client.waitForTransactionReceipt).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      knownCommitment: expect.objectContaining({ blockHeight: 110n }),
    }),
  );
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("settles an expired commitment from state when its receipt is missing", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({
    status: "committed",
    blockHeight: 110n,
  });
  const tip = expiry() + 1n;
  client.getChainTip.mockResolvedValue({ blockHeight: tip });
  effect.mockResolvedValue("absent");
  // No effect after expiry: the commitment cannot have succeeded.
  await expect(run()).rejects.toBeInstanceOf(ExpiredTransaction);
  expect(effect).toHaveBeenCalledWith(tip);
  expect(saved()).toBeUndefined();
});

it("keeps an expired transfer unknown without a permanent effect to check", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getChainTip.mockResolvedValue({ blockHeight: expiry() + 1n });
  await expect(
    transact(
      config,
      session,
      persist,
      () => {},
      "registration",
      client as unknown as Client,
      [call],
    ),
  ).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()?.confirmed).toBe(false);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("does not resubmit a known commitment when a later RPC loses its status", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValueOnce({
    status: "committed",
    blockHeight: 110n,
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("keeps the first commitment across stale status and conflicting receipt reads", async () => {
  observe([{ status: "committed", blockHeight: 109n }, { status: "retry" }]);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()?.blockHeight).toBe("109");
  client.getTransactionReceipt.mockResolvedValue(receipt("abort"));
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()?.blockHeight).toBe("109");
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("waits for expiry before it reads state as proof", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getChainTip.mockResolvedValue({ blockHeight: expiry() });
  effect.mockResolvedValue("absent");
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(effect).not.toHaveBeenCalled();
  expect(saved()).toBeDefined();
});

it("keeps the commitment that the client proved before a timeout", async () => {
  client.waitForTransactionReceipt.mockImplementation(async (hash) => {
    throw new ThruputError("transactionOutcomeUnknown", "timed out", {
      transaction: { hash, outcome: "unknown", reason: "timeout" },
      context: {
        knownCommitment: {
          networkHash: hashFromBase58(config.networkHash),
          transactionHash: hash,
          blockHeight: 120n,
        },
      },
    });
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(saved()!.blockHeight).toBe("120");
  expect(saved()!.confirmed).toBe(false);
});

it("resubmits only the saved bytes when the scheduler asks for a retry", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({ status: "retry" });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  const [first, second] = client.sendTransaction.mock.calls;
  expect(second).toEqual(first);
  expect(Object.keys(session.journal)).toEqual(["registration"]);
});

it("resends the same bytes when a block excludes the transaction during the wait", async () => {
  observe([
    { status: "retry", error: { source: "executor", code: 0 } },
    { status: "pending" },
  ]);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.sendTransaction).toHaveBeenCalledTimes(2);
  const [first, second] = client.sendTransaction.mock.calls;
  expect(second).toEqual(first);
});

it("backs off between resends", async () => {
  const retry = { status: "retry", error: { source: "executor", code: 0 } };
  observe(Array(8).fill(retry), 1_000);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  // Over 8 seconds, resends wait 1, 2, then 4 seconds: at 1, 3, and 7 seconds.
  expect(client.sendTransaction).toHaveBeenCalledTimes(4);
});

it("never resends during the wait while the node only lacks a status", async () => {
  observe([{ status: "unknown" }, { status: "unknown" }]);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("observes the transaction even when a recheck cannot send it again", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({
    status: "retry",
    error: { source: "executor", code: 0 },
  });
  client.sendTransaction.mockRejectedValue(new Error("RPC refused"));
  client.waitForTransactionReceipt.mockResolvedValue(receipt("return"));
  await run();
  expect(saved()!.confirmed).toBe(true);
});

it("never resends a transaction that the scheduler dropped for good", async () => {
  observe([{ status: "dropped", error: { source: "auth", code: 1 } }]);
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({
    status: "dropped",
    error: { source: "auth", code: 1 },
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.sendTransaction).toHaveBeenCalledOnce();
});

it("uses the scheduler name when available instead of the legacy number", () => {
  expect(
    resendable({
      status: "dropped",
      error: {
        source: "scheduler",
        name: "insufficientNativeTokens",
        code: 99,
      },
    }),
  ).toBe(true);
  expect(
    resendable({
      status: "dropped",
      error: { source: "scheduler", name: "expired", code: 4 },
    }),
  ).toBe(false);
});

it("resends a transaction dropped for native tokens, which funding can fix", async () => {
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  client.getTransactionStatus.mockResolvedValue({
    status: "dropped",
    error: { source: "scheduler", code: 4 },
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(client.sendTransaction).toHaveBeenCalledTimes(2);
});

it("says when contract storage funding keeps the transaction out", async () => {
  observe([
    {
      status: "retry",
      error: { source: "executor", code: 0 },
      recentFailure: {
        attemptBlockHeight: 101n,
        cause: {
          kind: "dbConflict",
          conflict: {
            address: addressFromBase58(config.address),
            code: "insufficientFunds",
            key: new Uint8Array(),
          },
        },
      },
    },
  ]);
  await expect(run()).rejects.toBeInstanceOf(StorageFundingLow);
  expect(saved()).toBeDefined();
});

it("does not blame the app's funding for another address's storage", async () => {
  observe([
    {
      status: "retry",
      error: { source: "executor", code: 0 },
      recentFailure: {
        attemptBlockHeight: 101n,
        cause: {
          kind: "dbConflict",
          conflict: {
            // A wallet's own balance item, not PayMVC or its credits token.
            address: new Uint8Array(32).fill(9),
            code: "insufficientFunds",
            key: new Uint8Array(),
          },
        },
      },
    },
  ]);
  const error = await run().catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(UnknownOutcome);
  expect(error).not.toBeInstanceOf(StorageFundingLow);
});

it("treats a node that admits other bytes as an unavailable broadcast", async () => {
  client.sendTransaction.mockResolvedValue({
    admission: "accepted",
    transactionHash: new Uint8Array(32),
  });
  await expect(run()).rejects.toBeInstanceOf(BroadcastUnavailable);
  expect(saved()).toBeDefined();
});
