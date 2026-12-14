import {
  AptosApiError,
  generateSignedTransaction,
  generateUserTransactionHash,
  Hex,
  type LedgerInfo,
  type SimpleTransaction,
  type TransactionResponse,
} from "@aptos-labs/ts-sdk";
import { latestLedger, server, type Deployment } from "./config";
import { signerFor, savedTransaction, type Session } from "./session";

export class UnknownOutcome extends Error {
  constructor() {
    super(
      "Outcome unknown. Recheck the saved transaction before trying another operation.",
    );
  }
}
export class BroadcastUnavailable extends UnknownOutcome {}
export class ResultPending extends UnknownOutcome {}
export class RevertedTransaction extends Error {
  constructor() {
    super(
      "The transaction failed on-chain. Your payment was not applied. Retry explicitly.",
    );
  }
}
export class ExpiredTransaction extends Error {
  constructor(
    message = "The saved transaction expired without execution. Retry explicitly.",
  ) {
    super(message);
  }
}
/** Another transaction from this wallet used the sequence number, so this one can never commit. */
export class ReplacedTransaction extends ExpiredTransaction {
  constructor() {
    super(
      "Another transaction from this wallet took this one's place. Nothing changed. Retry explicitly.",
    );
  }
}
/**
 * The sequence number is used and the effect is absent, but the node no longer has the
 * transaction: it failed on chain or another transaction took its place.
 */
export class UnappliedTransaction extends ExpiredTransaction {
  constructor() {
    super(
      "The saved transaction did not apply. Nothing changed. Retry explicitly.",
    );
  }
}
/** The node refused the saved transaction because the wallet cannot pay its gas. */
export class GasFundsRequired extends BroadcastUnavailable {
  constructor() {
    super();
    this.message =
      "This wallet needs more testnet APT for gas. The transaction is saved. Fund the wallet, then retry.";
  }
}
export type Progress = (message: string) => void;

export async function transact(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: Progress,
  label: string,
  build: (ledger: LedgerInfo) => Promise<SimpleTransaction>,
  /**
   * True when the operation's effect is not on chain at `version`. PayMVC effects are
   * never undone, so an absent effect after the sequence number was used proves that
   * the saved transaction did not apply.
   */
  absent?: (version: bigint) => Promise<boolean>,
) {
  const client = server(c);
  let record = s.journal[label];
  if (!record) {
    progress("Preparing transaction");
    const ledger = await latestLedger(c);
    if (ledger.chain_id !== c.chainId)
      throw new Error("Unexpected Aptos chain.");
    const transaction = await build(ledger);
    const senderAuthenticator = client.transaction.sign({
      signer: signerFor(s),
      transaction,
    });
    const signed = { transaction, senderAuthenticator };
    record = {
      raw: Hex.fromHexInput(generateSignedTransaction(signed)).toString(),
      hash: generateUserTransactionHash(signed),
      confirmed: false,
    };
    s.journal[label] = record;
    persist();
  }
  if (record.confirmed) return record.hash;
  // Write again before any broadcast, so a session that can no longer be saved never
  // sends a transaction whose outcome it cannot record.
  persist();
  progress("Waiting for confirmation");
  const saved = savedTransaction(record.raw);
  const raw = saved.transaction.rawTransaction;
  const finish = (version: string) => {
    record.confirmed = true;
    record.committedVersion = version;
    persist();
    return record.hash;
  };
  const release = (error: Error) => {
    delete s.journal[label];
    persist();
    return error;
  };
  /** The committed transaction at the saved sequence number, when history still has it. */
  const atSequence = async () => {
    const [found] = await client.getAccountTransactions({
      accountAddress: raw.sender,
      options: { offset: raw.sequence_number, limit: 1 },
    });
    return found?.type === "user_transaction" ? found : undefined;
  };
  /**
   * The sender's next sequence number at `version`. Using a sequence number creates the
   * account resource, so an account without one has used none. A node that has not
   * reached `version` also answers 404, with `version_not_found`, which proves nothing.
   */
  const nextSequence = async (version: string) => {
    try {
      const account = await client.getAccountResource<{
        sequence_number: string;
      }>({
        accountAddress: raw.sender,
        resourceType: "0x1::account::Account",
        options: { ledgerVersion: BigInt(version) },
      });
      return BigInt(account.sequence_number);
    } catch (error) {
      if (
        error instanceof AptosApiError &&
        error.status === 404 &&
        error.data?.error_code === "resource_not_found"
      )
        return 0n;
      throw new UnknownOutcome();
    }
  };
  let result: TransactionResponse | undefined;
  try {
    result = await client.getTransactionByHash({
      transactionHash: record.hash,
    });
  } catch (error) {
    if (!(error instanceof AptosApiError) || error.status !== 404)
      throw new UnknownOutcome();
    // One ledger version answers every question below, so the reads agree with each
    // other even when a load balancer sends them to different nodes.
    const ledger = await latestLedger(c).catch(() => {
      throw new UnknownOutcome();
    });
    if (ledger.chain_id !== c.chainId) throw new UnknownOutcome();
    const version = ledger.ledger_version;
    if ((await nextSequence(version)) > raw.sequence_number) {
      // Some transaction used the sequence number. History, when the node still has
      // it, names that transaction; state answers the rest.
      const used = await atSequence().catch(() => undefined);
      if (used?.hash === record.hash) result = used;
      else {
        // Funding and external transfers have no durable PayMVC entry.
        if (!absent) throw new UnknownOutcome();
        const absentAt = await absent(BigInt(version)).catch(() => {
          throw new UnknownOutcome();
        });
        if (!absentAt) return finish(version);
        throw release(
          used ? new ReplacedTransaction() : new UnappliedTransaction(),
        );
      }
    } else if (
      BigInt(ledger.ledger_timestamp) / 1_000_000n >
      raw.expiration_timestamp_secs
    ) {
      // The sequence number is unused and the transaction expired, so it can never
      // commit. This needs no transaction history.
      throw release(new ExpiredTransaction());
    } else {
      try {
        await client.transaction.submit.simple(saved);
      } catch (error) {
        // A definite rejection keeps the saved bytes: they can still succeed later,
        // for example after the wallet is funded. SEQUENCE_NUMBER_TOO_OLD means the
        // number was used meanwhile; the next recheck resolves it from state.
        if (
          error instanceof AptosApiError &&
          /INSUFFICIENT_BALANCE_FOR_TRANSACTION_FEE/.test(
            JSON.stringify(error.data),
          )
        )
          throw new GasFundsRequired();
        throw new BroadcastUnavailable();
      }
    }
  }
  if (!result || result.type === "pending_transaction") {
    try {
      result = await client.waitForTransaction({
        transactionHash: record.hash,
        options: { timeoutSecs: 30, checkSuccess: false },
      });
    } catch {
      throw new ResultPending();
    }
  }
  if (result.type !== "user_transaction") throw new UnknownOutcome();
  if (!result.success) throw release(new RevertedTransaction());
  return finish(result.version);
}
