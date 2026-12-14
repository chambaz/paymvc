import { beforeEach, expect, it, vi } from "vitest";
import {
  Account,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { newSession, signerFor, type Session } from "../../src/chain/session";
import {
  BroadcastUnavailable,
  ExpiredTransaction,
  RejectedTransaction,
  RevertedTransaction,
  transact,
  UnknownOutcome,
} from "../../src/chain/transactions";
import type { Deployment } from "../../src/chain/config";
import { readApp } from "../../src/chain/payments";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  send: vi.fn(),
  simulate: vi.fn(),
}));
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: () => ({
    getTransaction: mocks.get,
    sendTransaction: mocks.send,
    simulateTransaction: mocks.simulate,
    getLatestLedger: async () => ({ sequence: 10, closeTime: "100" }),
    getAccount: async (id: string) => new Account(id, "1"),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
  }),
}));
const c: Deployment = {
  network: "localnet",
  passphrase: Networks.STANDALONE,
  rpcUrl: "http://127.0.0.1:8000/rpc",
  horizonUrl: "http://127.0.0.1:8000",
  faucetUrl: "http://127.0.0.1:8000/friendbot",
  contract: StrKey.encodeContract(Buffer.alloc(32, 1)),
  token: StrKey.encodeContract(Buffer.alloc(32, 2)),
  codeHash: "1".repeat(64),
  tokenHash: "2".repeat(64),
};
let s: Session;
const missing = {
  status: "NOT_FOUND",
  latestLedgerCloseTime: 100,
  latestLedger: 50,
  oldestLedger: 1,
};
beforeEach(() => {
  vi.resetAllMocks();
  s = newSession(c);
  const signer = signerFor(s);
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: c.passphrase,
  })
    .addOperation(Operation.manageData({ name: "test", value: "x" }))
    .setTimebounds(0, 200)
    .build();
  tx.sign(signer);
  s.journal.test = {
    raw: tx.toXDR(),
    hash: Buffer.from(tx.hash()).toString("hex"),
    confirmed: false,
    preparedLedger: 10,
  };
});
const run = (effect?: (minLedger: number) => Promise<boolean>) =>
  transact(
    c,
    s,
    () => {},
    () => {},
    "test",
    async () => {
      throw new Error("Must reuse saved bytes");
    },
    effect,
  );
it("preserves bytes after a failed submission and reconciles later success", async () => {
  mocks.get.mockResolvedValue(missing);
  mocks.send.mockRejectedValue(new Error("busy"));
  const raw = s.journal.test!.raw;
  await expect(run()).rejects.toBeInstanceOf(BroadcastUnavailable);
  expect(s.journal.test!.raw).toBe(raw);
  mocks.get.mockResolvedValue({ status: "SUCCESS" });
  await run();
  expect(s.journal.test!.confirmed).toBe(true);
  expect(mocks.send).toHaveBeenCalledTimes(1);
});
it("requires closed-ledger expiry and full RPC history before replacing evidence", async () => {
  mocks.get.mockResolvedValue({ ...missing, latestLedgerCloseTime: 201 });
  await expect(run()).rejects.toBeInstanceOf(ExpiredTransaction);
  expect(s.journal.test).toBeUndefined();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("retains evidence when history no longer covers its submission", async () => {
  mocks.get.mockResolvedValue({
    ...missing,
    latestLedgerCloseTime: 201,
    oldestLedger: 11,
  });
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(s.journal.test).toBeDefined();
});
it("proves expiry from state when history no longer covers its submission", async () => {
  mocks.get.mockResolvedValue({
    ...missing,
    latestLedgerCloseTime: 201,
    oldestLedger: 11,
  });
  await expect(run(async () => false)).rejects.toBeInstanceOf(
    ExpiredTransaction,
  );
  expect(s.journal.test).toBeUndefined();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("keeps pruned evidence through unavailable and lagging reads, then confirms from the expiry ledger", async () => {
  mocks.get.mockResolvedValue({
    ...missing,
    latestLedgerCloseTime: 201,
    oldestLedger: 11,
  });
  const account = signerFor(s).publicKey();
  const effect = (minLedger: number) =>
    readApp<boolean>(c, account, "registered", { account }, minLedger);
  const simulation = (latestLedger: number, registered: boolean) => ({
    latestLedger,
    transactionData: new SorobanDataBuilder(),
    result: { retval: xdr.ScVal.scvBool(registered) },
  });
  mocks.simulate
    .mockRejectedValueOnce(new Error("RPC down"))
    .mockResolvedValueOnce(simulation(49, false))
    .mockResolvedValueOnce(simulation(50, true));
  const saved = structuredClone(s.journal.test);
  for (let i = 0; i < 2; i++) {
    await expect(run(effect)).rejects.toBeInstanceOf(UnknownOutcome);
    expect(s.journal.test).toEqual(saved);
    s = structuredClone(s);
  }
  await run(effect);
  expect(s.journal.test).toEqual({ ...saved, confirmed: true });
  expect(mocks.send).not.toHaveBeenCalled();
});
it("never uses state before the deadline", async () => {
  mocks.get.mockResolvedValue({ ...missing, oldestLedger: 11 });
  mocks.send.mockRejectedValue(new Error("busy"));
  const absent = vi.fn(async () => true);
  await expect(run(absent)).rejects.toBeInstanceOf(BroadcastUnavailable);
  expect(absent).not.toHaveBeenCalled();
  expect(s.journal.test).toBeDefined();
});
it("stops before broadcast when signed evidence cannot be saved", async () => {
  await expect(
    transact(
      c,
      s,
      () => {
        throw new Error("storage unavailable");
      },
      () => {},
      "test",
      async () => [],
    ),
  ).rejects.toThrow("storage unavailable");
  expect(mocks.get).not.toHaveBeenCalled();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("retains evidence when reconciliation is unavailable", async () => {
  mocks.get.mockRejectedValue(new Error("offline"));
  await expect(run()).rejects.toBeInstanceOf(UnknownOutcome);
  expect(s.journal.test).toBeDefined();
  expect(mocks.send).not.toHaveBeenCalled();
});
it("reports a network rejection without discarding evidence", async () => {
  mocks.get.mockResolvedValue(missing);
  mocks.send.mockResolvedValue({ status: "ERROR" });
  const error = await run().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RejectedTransaction);
  expect((error as Error).message).toContain(
    "The network rejected this transaction",
  );
  expect(s.journal.test).toBeDefined();
});
it("reports a busy RPC for TRY_AGAIN_LATER", async () => {
  mocks.get.mockResolvedValue(missing);
  mocks.send.mockResolvedValue({ status: "TRY_AGAIN_LATER" });
  const error = await run().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(BroadcastUnavailable);
  expect(error).not.toBeInstanceOf(RejectedTransaction);
  expect(s.journal.test).toBeDefined();
});

/** A diagnostic event from a real registration that lost a race on a local network. */
const outsideFootprint = xdr.DiagnosticEvent.fromXdr(
  Buffer.from(
    "AAAAAAAAAAAAAAABpx6zSkxayznTp0l7sghygxqrSVW6vfVJ9b8LxC3v1qYAAAACAAAAAAAAAAIAAAAPAAAABWVycm9yAAAAAAAAAgAAAAMAAAAFAAAAEAAAAAEAAAADAAAADgAAADt0cnlpbmcgdG8gYWNjZXNzIGNvbnRyYWN0IGRhdGEga2V5IG91dHNpZGUgb2YgdGhlIGZvb3RwcmludAAAAAASAAAAAaces0pMWss506dJe7IIcoMaq0lVur31SfW/C8Qt79amAAAAEAAAAAEAAAACAAAADwAAAAZNZW1iZXIAAAAAAAUAAAAAAAAABA==",
    "base64",
  ),
);
/** A diagnostic `error` event that carries `error`. */
const errorEvent = (error: xdr.ScError) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(error)],
          data: xdr.ScVal.scvVoid(),
        }),
      ),
    }),
  });
const failed = (diagnosticEventsXdr?: xdr.DiagnosticEvent[]) => ({
  status: "FAILED",
  latestLedgerCloseTime: 100,
  oldestLedger: 1,
  diagnosticEventsXdr,
});
it("explains a failure from a write outside the simulated footprint", async () => {
  mocks.get.mockResolvedValue(failed([outsideFootprint]));
  const error = await run().catch((error: unknown) => error);
  expect(error).toBeInstanceOf(RevertedTransaction);
  expect((error as Error).message).toContain(
    "Another transaction changed the same data first",
  );
  expect(s.journal.test).toBeUndefined();
});
it("names the contract error of a failed transaction", async () => {
  mocks.get.mockResolvedValue(failed([errorEvent(xdr.ScError.sceContract(9))]));
  await expect(run()).rejects.toThrow("already been resolved");
});
it("keeps the general message when the RPC returns no diagnostics", async () => {
  mocks.get.mockResolvedValue(failed());
  await expect(run()).rejects.toThrow(
    "The transaction failed on chain, and nothing changed. Retry.",
  );
});
it("keeps the general message for another storage limit", async () => {
  mocks.get.mockResolvedValue(
    failed([
      errorEvent(xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit)),
    ]),
  );
  await expect(run()).rejects.toThrow(
    "The transaction failed on chain, and nothing changed. Retry.",
  );
});
it("waits for a duplicate submission to land", async () => {
  mocks.get
    .mockResolvedValueOnce(missing)
    .mockResolvedValue({ status: "SUCCESS" });
  mocks.send.mockResolvedValue({ status: "DUPLICATE" });
  await run();
  expect(s.journal.test!.confirmed).toBe(true);
});
it("signs nothing when archived data needs a separate restore", async () => {
  delete s.journal.test;
  const data = new SorobanDataBuilder().build();
  mocks.simulate.mockResolvedValue({
    id: "1",
    latestLedger: 10,
    events: [],
    _parsed: true,
    transactionData: new SorobanDataBuilder(),
    minResourceFee: "1",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
    restorePreamble: { minResourceFee: "1", transactionData: data },
  });
  await expect(
    transact(
      c,
      s,
      () => {},
      () => {},
      "test",
      async () => [Operation.manageData({ name: "test", value: "x" })],
    ),
  ).rejects.toThrow("Ask the app's maintainer to restore it");
  expect(s.journal.test).toBeUndefined();
  expect(mocks.send).not.toHaveBeenCalled();
});
