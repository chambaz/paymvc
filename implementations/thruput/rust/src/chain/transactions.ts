import {
  assertTransactionAdmission,
  bytesEqual,
  createDefaultWalletBatchInvocation,
  createSubmissionEvidence,
  createWalletClient,
  fromHex0x,
  gasAmount,
  hashFromBase58,
  isThruputError,
  isUnsupportedRpcValue,
  toBase58,
  toHex0x,
  walletGasLimit,
  type Invocation,
  type TransactionReceipt,
  type TransactionStatus,
} from "@thruputchain/client";
import {
  deserializeSignedTransaction,
  serializeSignedTransaction,
} from "@thruputchain/client/transaction";
import { deploymentKey, type Client, type Deployment } from "./config";
import { signerFor, type Session } from "./session";

/**
 * Gas for the wallet's own work. The root gas limit adds the calls' gas to it.
 * A whole decline, wallet included, used 49k on hog-devnode 0.1.37.
 */
export const WALLET_GAS = gasAmount(250_000n);
/** A signed transaction can be included for this many blocks after preparation. */
const EXPIRY_BLOCKS = 200n;
/** The first wait before the same signed bytes are sent again; each resend doubles it. */
const RESEND_BACKOFF_MS = 1_000;
/** `SchedulerErrorCode`: the sender's free native tokens do not cover the gas limit. */
const INSUFFICIENT_NATIVE_TOKENS = 4;

export class UnknownOutcome extends Error {
  constructor(
    message = "Outcome unknown. Recheck the original operation before trying another payment.",
  ) {
    super(message);
  }
}
export class ResultPending extends UnknownOutcome {}
export class BroadcastUnavailable extends UnknownOutcome {}
/** The network excluded the transaction because a contract cannot fund new storage. */
export class StorageFundingLow extends UnknownOutcome {
  constructor() {
    super(
      "The app's contract storage funding is too low, so the network has not included this transaction. Nothing new was signed. The maintainer must fund the contract; then recheck.",
    );
  }
}
export class RevertedTransaction extends Error {
  constructor() {
    super(
      "The transaction failed on chain. Your credits were not moved. Check funding and retry explicitly.",
    );
  }
}
export class ExpiredTransaction extends Error {
  constructor() {
    super(
      "The transaction expired, and a later chain read proves it did not change this operation. Retry explicitly.",
    );
  }
}

export type Progress = (message: string) => void;

/**
 * Whether the scheduler permits sending the same signed bytes again. The node
 * never retries a transaction by itself. `retry` permits another attempt. A
 * `dropped` transaction must change, except when the sender lacked native
 * tokens: after funding, the same bytes can land. An expired transaction is
 * `dropped` for another reason, so resends stop at expiry.
 */
export function resendable(status: TransactionStatus) {
  if (isUnsupportedRpcValue(status)) return false;
  if (status.status === "retry") return true;
  return (
    status.status === "dropped" &&
    status.error.source === "scheduler" &&
    status.error.code === INSUFFICIENT_NATIVE_TOKENS
  );
}

/**
 * Whether an excluded attempt failed because PayMVC or its credits token could
 * not fund new storage. Other addresses, such as a wallet's own balance item,
 * are not the app's funding.
 */
function storageFundingFailed(c: Deployment, status: TransactionStatus) {
  if (isUnsupportedRpcValue(status)) return false;
  const failure =
    status.status === "recentFailure"
      ? status
      : "recentFailure" in status
        ? status.recentFailure
        : undefined;
  const cause = failure?.cause;
  return (
    cause !== undefined &&
    !isUnsupportedRpcValue(cause) &&
    cause.kind === "dbConflict" &&
    cause.conflict.code === "insufficientFunds" &&
    [c.address, c.credits].includes(toBase58(cause.conflict.address))
  );
}

/**
 * Sign, save, broadcast, and confirm one transaction for `label`. The
 * wallet runs `calls` in order as one atomic batch.
 *
 * Only these signed bytes are ever sent for `label`. A block can exclude a
 * transaction, and the node never retries it by itself. So while the bytes are
 * valid, they are sent again, with backoff, when the scheduler permits another
 * attempt. A recheck also sends them once when the node does not know them.
 * The same bytes land at most once.
 *
 * A saved transaction is always reconciled first. Its record is deleted only
 * after proof: a failed receipt, or expiry plus `proveAbsent` showing that the
 * operation did not happen. Only then can a later call sign a new transaction.
 */
export async function transact(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: Progress,
  label: string,
  client: Client,
  calls: readonly Invocation[],
  proveAbsent: (minStateBlockHeight: bigint) => Promise<boolean>,
) {
  if (s.deployment !== deploymentKey(c))
    throw new Error("This wallet belongs to another deployment.");
  let record = s.journal[label];
  if (record?.confirmed) return;
  const network = hashFromBase58(c.networkHash);
  let fundingFailed = false;

  const finish = (receipt: TransactionReceipt) => {
    record!.blockHeight = receipt.blockHeight.toString();
    if (!("result" in receipt.execution)) {
      persist();
      throw new UnknownOutcome();
    }
    if (receipt.execution.result !== "return") {
      delete s.journal[label];
      persist();
      throw new RevertedTransaction();
    }
    record!.confirmed = true;
    if (receipt.blockHeight > BigInt(s.stateHeight))
      s.stateHeight = receipt.blockHeight.toString();
    persist();
  };

  /** Send the saved bytes, and require the node to admit exactly them. */
  const send = async () => {
    const bytes = fromHex0x(record!.raw);
    const evidence = createSubmissionEvidence(bytes, network);
    const response = await client.sendTransaction({ signedTransaction: bytes });
    assertTransactionAdmission(response, evidence);
    if (!bytesEqual(response.transactionHash, evidence.transactionHash))
      throw new Error("The node admitted a different transaction.");
  };

  if (record) {
    progress("Checking the original transaction");
    try {
      const transactionHash = hashFromBase58(record.hash);
      const receipt = await client.getTransactionReceipt({ transactionHash });
      if (receipt) return finish(receipt);
      const status = await client.getTransactionStatus({ transactionHash });
      fundingFailed = storageFundingFailed(c, status);
      if (!isUnsupportedRpcValue(status) && status.status === "committed") {
        record.blockHeight = status.blockHeight.toString();
        persist();
      }
      const signed = deserializeSignedTransaction(fromHex0x(record.raw));
      const expiry = signed.tx.uniquifier.block_expiry_height;
      const tip = await client.getChainTip();
      if (tip.blockHeight > expiry) {
        // The transaction can no longer be included, and any inclusion was at or
        // before its expiry. So current state decides. The effect confirms it, even
        // when the node no longer has its receipt.
        if (!(await proveAbsent(tip.blockHeight))) {
          record.confirmed = true;
          record.blockHeight ??= tip.blockHeight.toString();
          if (tip.blockHeight > BigInt(s.stateHeight))
            s.stateHeight = tip.blockHeight.toString();
          persist();
          return;
        }
        // No effect after expiry: the transaction never landed, or a known
        // commitment executed and failed. Either way it cannot change this
        // operation now, and the operation ID still blocks a duplicate.
        delete s.journal[label];
        persist();
        throw new ExpiredTransaction();
      }
      // The node may never have received the bytes (`unknown`), so a recheck
      // sends them once. A failed send proves nothing; the wait still observes.
      if (
        resendable(status) ||
        (!isUnsupportedRpcValue(status) && status.status === "unknown")
      )
        await send().catch(() => {});
    } catch (error) {
      if (
        error instanceof ExpiredTransaction ||
        error instanceof RevertedTransaction ||
        error instanceof UnknownOutcome
      )
        throw error;
      // A failed read or resend proves nothing either way.
      throw new UnknownOutcome();
    }
  } else {
    progress("Preparing transaction");
    const wallet = createWalletClient({ client, account: signerFor(s) });
    const unsigned = await wallet.prepareTransaction({
      invocation: createDefaultWalletBatchInvocation(wallet.account.address, {
        invocations: calls,
        gasLimit: walletGasLimit(calls, WALLET_GAS),
      }),
      expiryBlocks: EXPIRY_BLOCKS,
    });
    const bytes = serializeSignedTransaction(
      await wallet.signTransaction(unsigned),
    );
    record = {
      raw: toHex0x(bytes),
      hash: toBase58(createSubmissionEvidence(bytes, network).transactionHash),
      confirmed: false,
    };
    s.journal[label] = record;
    // If the save fails, nothing is broadcast. The SDK's wallet helpers offer
    // the same guarantee through their `onSigned` callback.
    persist();
    try {
      await send();
    } catch {
      throw new BroadcastUnavailable();
    }
  }

  progress("Waiting for confirmation");
  let nextSend = performance.now() + RESEND_BACKOFF_MS;
  let backoff = RESEND_BACKOFF_MS;
  let receipt: TransactionReceipt;
  try {
    receipt = await client.waitForTransactionReceipt(
      hashFromBase58(record.hash),
      {
        timeoutMs: 30_000,
        expectedNetworkHash: network,
        knownCommitment: record.blockHeight
          ? {
              networkHash: network,
              transactionHash: hashFromBase58(record.hash),
              blockHeight: BigInt(record.blockHeight),
            }
          : undefined,
        // The wait only observes. Send the same bytes again when the scheduler
        // permits another attempt, with a doubling backoff.
        onStatus(status) {
          fundingFailed ||= storageFundingFailed(c, status);
          if (!resendable(status) || performance.now() < nextSend) return;
          backoff *= 2;
          nextSend = performance.now() + backoff;
          // A failed resend proves nothing; observation continues.
          send().catch(() => {});
        },
      },
    );
  } catch (error) {
    const commitment =
      isThruputError(error, "transactionOutcomeUnknown") &&
      error.context.knownCommitment;
    if (commitment) {
      record.blockHeight = commitment.blockHeight.toString();
      persist();
    }
    throw fundingFailed && !commitment
      ? new StorageFundingLow()
      : new UnknownOutcome();
  }
  finish(receipt);
}
