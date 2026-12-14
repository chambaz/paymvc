import {
  Account,
  Contract,
  rpc,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { server, type Deployment } from "./config";
import { signerFor, type Session } from "./session";
import { contractError, simulationError } from "./errors";

/**
 * The inclusion fee in stroops: the network's recent 90th percentile, at least the
 * minimum and at most 0.01 XLM. A fee above the market lands faster under surge
 * pricing, so a saved transaction rarely expires.
 */
export function inclusionFee(p90: string) {
  const fee = Number(p90);
  return String(
    Number.isFinite(fee) ? Math.min(Math.max(fee, 10_000), 100_000) : 10_000,
  );
}

export class UnknownOutcome extends Error {
  constructor() {
    super(
      "The transaction outcome is unknown. Progress saved. Retry to check it.",
    );
  }
}
export class BroadcastUnavailable extends Error {
  constructor(
    message = "The RPC is busy or unavailable. Progress saved. Please retry.",
  ) {
    super(message);
  }
}
// The broadcast did not land. Evidence stays saved and Retry stays available.
export class RejectedTransaction extends BroadcastUnavailable {
  constructor() {
    super(
      "The network rejected this transaction. Your progress is saved; retry after it expires to prepare a new one.",
    );
  }
}
export class RevertedTransaction extends Error {
  constructor(
    message = "The transaction failed on chain, and nothing changed. Retry.",
  ) {
    super(message);
  }
}

/**
 * Why a transaction failed on chain, from the first host error in its diagnostic
 * events. A transaction's footprint is fixed at simulation. A write to a key that
 * depends on a counter, such as the next directory slot, falls outside it when
 * another transaction moved the counter first.
 */
/** Whether a host error's data says that a key was outside the footprint. */
function outsideFootprint(data: xdr.ScVal) {
  const values = data.type === "scvVec" ? (data.vec ?? []) : [data];
  return values.some(
    (value) =>
      value.type === "scvString" &&
      value.value.includes("outside of the footprint"),
  );
}

export function failureMessage(
  events: readonly xdr.DiagnosticEvent[] = [],
): string | undefined {
  for (const event of events) {
    const { topics, data } = event.event.body.v0;
    const [name, value] = topics;
    if (
      name?.type !== "scvSymbol" ||
      name.value !== "error" ||
      value?.type !== "scvError"
    )
      continue;
    const error = value.error;
    if (error.type === "sceContract") return contractError(error.contractCode);
    if (
      error.type === "sceStorage" &&
      error.code.name === "scecExceededLimit" &&
      outsideFootprint(data)
    )
      return "Another transaction changed the same data first, so this one failed and nothing changed. Retry.";
    return undefined;
  }
  return undefined;
}

export class ExpiredTransaction extends Error {
  constructor() {
    super(
      "The saved transaction expired without confirmation. Retry to prepare it again.",
    );
  }
}
export class ResultPending extends Error {
  constructor() {
    super("The network is still updating this result. Your progress is saved.");
  }
}
export async function readContract(
  c: Deployment,
  source: string,
  contract: string,
  method: string,
  args: xdr.ScVal[] = [],
  minLedger?: number,
): Promise<xdr.ScVal> {
  // Simulation does not consume the account sequence or broadcast a transaction.
  const tx = new TransactionBuilder(new Account(source, "0"), {
    fee: "100",
    networkPassphrase: c.passphrase,
  })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(120)
    .build();
  const result = await server(c).simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(result) || !result.result)
    throw new Error("The contract read could not be completed. Please retry.");
  if (minLedger !== undefined && !(result.latestLedger >= minLedger))
    throw new UnknownOutcome();
  return result.result.retval;
}

export type Progress = (message: string) => void;

export async function transact(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: Progress,
  label: string,
  operations: () => Promise<xdr.Operation[]>,
  /** Check for the durable effect at or after the ledger that proves expiry. */
  effect?: (minLedger: number) => Promise<boolean>,
) {
  const client = server(c);
  let record = s.journal[label];
  if (!record) {
    progress("Preparing transaction");
    const signer = signerFor(s);
    const [ledger, account, fees] = await Promise.all([
      client.getLatestLedger(),
      client.getAccount(signer.publicKey()),
      client.getFeeStats(),
    ]);
    const builder = new TransactionBuilder(account, {
      fee: inclusionFee(fees.sorobanInclusionFee.p90),
      networkPassphrase: c.passphrase,
    });
    for (const op of await operations()) builder.addOperation(op);
    const draft = builder
      .setTimebounds(0, Number(ledger.closeTime) + 180)
      .build();
    // Simulation returns the resources, fee, and footprint the network requires.
    const sim = await client.simulateTransaction(draft);
    if (!rpc.Api.isSimulationSuccess(sim))
      throw new Error(
        simulationError(rpc.Api.isSimulationError(sim) ? sim.error : ""),
      );
    if (rpc.Api.isSimulationRestore(sim))
      throw new Error(
        "This step needs archived contract data restored, and the restore does not fit in one transaction. Ask the app's maintainer to restore it, then retry.",
      );
    const tx = rpc.assembleTransaction(draft, sim).build();
    tx.sign(signer);
    record = {
      raw: tx.toXDR(),
      hash: Buffer.from(tx.hash()).toString("hex"),
      preparedLedger: ledger.sequence,
      confirmed: false,
    };
    s.journal[label] = record;
  }
  // Retry storage too: a previous save may have failed after updating memory.
  persist();
  if (record.confirmed) return;
  progress("Waiting for confirmation");
  const tx = TransactionBuilder.fromXDR(record.raw, c.passphrase);
  if (!(tx instanceof Transaction))
    throw new Error("Unsupported saved transaction.");
  // Returns true when confirmed. Throws when the chain proves failure or expiry.
  const reconcile = async () => {
    const result = await client.getTransaction(record.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      record.confirmed = true;
      persist();
      return true;
    }
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      delete s.journal[label];
      persist();
      throw new RevertedTransaction(failureMessage(result.diagnosticEventsXdr));
    }
    // A different RPC replica can serve a simulation behind this closed ledger.
    if (result.latestLedgerCloseTime > Number(tx.timeBounds!.maxTime)) {
      const fullHistory = result.oldestLedger <= record.preparedLedger;
      if (!fullHistory) {
        if (!effect || !Number.isSafeInteger(result.latestLedger))
          throw new UnknownOutcome();
        if (await effect(result.latestLedger)) {
          record.confirmed = true;
          persist();
          return true;
        }
      }
      delete s.journal[label];
      persist();
      throw new ExpiredTransaction();
    }
    return false;
  };
  try {
    if (await reconcile()) return;
    const status = await client.sendTransaction(tx).then(
      (response) => response.status,
      () => "UNAVAILABLE" as const,
    );
    // The broadcast did not land now, but an earlier one may have. Reconcile first.
    // ERROR means the network refused these bytes (for example a stale sequence).
    // Keep the evidence: only proven expiry or failure allows a new transaction.
    if (
      status === "ERROR" ||
      status === "TRY_AGAIN_LATER" ||
      status === "UNAVAILABLE"
    ) {
      if (await reconcile()) return;
      throw status === "ERROR"
        ? new RejectedTransaction()
        : new BroadcastUnavailable();
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      if (await reconcile()) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new UnknownOutcome();
  } catch (error) {
    // RejectedTransaction is a BroadcastUnavailable. Any other error, such as a
    // failed lookup, leaves the outcome unknown.
    if (
      error instanceof RevertedTransaction ||
      error instanceof ExpiredTransaction ||
      error instanceof BroadcastUnavailable
    )
      throw error;
    throw new UnknownOutcome();
  }
}
