import {
  createWalletClient,
  keccak256,
  parseTransaction,
  type Address,
  type Hex,
  type TransactionReceipt,
  BaseError,
  HttpRequestError,
  InsufficientFundsError,
  TransactionReceiptNotFoundError,
} from "viem";
import { chainFor, publicClient, transport, type Deployment } from "./config";
import { networkFor } from "../networks";
import { accountFor, type Session } from "./session";

export class UnknownOutcome extends Error {
  constructor(public hash: Hex) {
    super(
      "Outcome unknown. Recheck the original transaction before continuing.",
    );
  }
}
export class RevertedTransaction extends Error {
  constructor() {
    super("The transaction failed on-chain. No payment was completed.");
  }
}
export class ReplacedTransaction extends RevertedTransaction {
  constructor() {
    super();
    this.message =
      "This transaction was not mined: another transaction from this wallet used its place. Retry to check the request again.";
  }
}
export class BroadcastUnavailable extends Error {
  constructor(error: unknown) {
    const cause =
      error instanceof BaseError
        ? error.walk(
            (cause) =>
              cause instanceof HttpRequestError ||
              cause instanceof InsufficientFundsError,
          )
        : undefined;
    super(
      cause instanceof InsufficientFundsError
        ? "This wallet needs more native tokens for fees. The transaction is saved. Fund the wallet, then retry."
        : cause instanceof HttpRequestError && cause.status === 429
          ? "The RPC is busy. Progress saved. Please retry."
          : "The RPC could not confirm submission. Progress saved. Retry to check the saved transaction.",
    );
  }
}
export type Progress = (message: string) => void;

export class ResultPending extends Error {
  constructor() {
    super("The network is still updating this result. Your progress is saved.");
  }
}

export type Recovery = {
  // A visible effect permits receipt lookup only.
  effectVisible?: boolean;
  allowReprice?: boolean;
  noEffect?: (block: bigint) => Promise<boolean>;
};

type Record = Session["journal"][string];

/**
 * Persist the exact signed bytes before broadcast. Retries reuse the same nonce. A
 * transaction is signed again only with the same nonce and higher fees, so at most one
 * version can be mined.
 */
export async function transact(
  config: Deployment,
  session: Session,
  persist: () => void,
  progress: Progress,
  label: string,
  to: Address,
  data: Hex = "0x",
  value = 0n,
  recovery: Recovery = {},
) {
  const wallet = createWalletClient({
    account: accountFor(session),
    chain: chainFor(config),
    transport: transport(config),
  });
  let record: Record | undefined = session.journal[label];
  const retry = Boolean(record);
  if (!record) {
    progress("Preparing transaction");
    const request = await wallet.prepareTransactionRequest({ to, data, value });
    const raw = await wallet.signTransaction(request);
    record = { raw, hash: keccak256(raw), confirmed: false };
    session.journal[label] = record;
  }
  // Also persist on retries: a previous storage write may have failed after creating the in-memory record.
  persist(); // If storage fails, nothing is broadcast.
  progress("Waiting for confirmation");
  return settle(config, session, persist, label, record, retry, recovery);
}

async function settle(
  config: Deployment,
  session: Session,
  persist: () => void,
  label: string,
  saved: Record,
  retry: boolean,
  recovery: Recovery,
) {
  const client = publicClient(config);
  let record = saved;
  const versions = () => [record.hash, ...(record.earlier ?? [])];
  // Only "not found" means no receipt. Any other read error proves nothing, so it
  // propagates and the outcome stays unknown.
  const minedVersion = async () => {
    for (const hash of versions()) {
      const receipt = await client
        .getTransactionReceipt({ hash })
        .catch((error: unknown) => {
          if (error instanceof TransactionReceiptNotFoundError) return null;
          throw error;
        });
      if (receipt && receipt.transactionHash !== hash)
        throw new UnknownOutcome(hash);
      if (receipt) return receipt;
    }
    return null;
  };
  // A consumed nonce alone cannot distinguish a replacement from a pruned
  // receipt. Locate the finalized block where this account spent the nonce.
  const replacement = async () => {
    const { nonce } = parseTransaction(record.raw);
    const address = accountFor(session).address;
    if (nonce === undefined) throw new UnknownOutcome(record.hash);
    if ((await client.getTransactionCount({ address })) <= nonce) return null;
    const receipt = await minedVersion();
    if (receipt) return receipt;
    const final = await client.getBlock({ blockTag: "finalized" });
    const spent = async (blockNumber: bigint) =>
      (await client.getTransactionCount({ address, blockNumber })) > nonce;
    if (!(await spent(final.number))) throw new UnknownOutcome(record.hash);
    // Search recent history first. A non-archive RPC may not serve old state.
    let high = final.number;
    let low = 0n;
    for (let distance = 1n; distance <= final.number; distance *= 2n) {
      const probe = final.number - distance;
      if (!(await spent(probe))) {
        low = probe + 1n;
        break;
      }
      high = probe;
    }
    while (low < high) {
      const middle = (low + high) / 2n;
      if (await spent(middle)) high = middle;
      else low = middle + 1n;
    }
    const block = await client.getBlock({
      blockNumber: high,
      includeTransactions: true,
    });
    const conflict = block.transactions.find(
      (tx) =>
        tx.from.toLowerCase() === address.toLowerCase() && tx.nonce === nonce,
    );
    if (
      !conflict ||
      versions().includes(conflict.hash) ||
      (recovery.noEffect && !(await recovery.noEffect(final.number)))
    )
      throw new UnknownOutcome(record.hash);
    return "replaced" as const;
  };
  const fail = (error: Error) => {
    // Only proof from the chain reaches here, so a new attempt cannot pay twice.
    delete session.journal[label];
    persist();
    return error;
  };
  let receipt: TransactionReceipt | null = null;
  try {
    // A saved transaction may already be mined, replaced, or priced below the base fee.
    // Even previously confirmed entries are checked again when replaying setup after a reload.
    if (retry) {
      receipt = await minedVersion();
      // A lagging effect read and a pruned receipt cannot disprove an
      // earlier confirmation. Never replace or rebroadcast it on that basis.
      if (!receipt && recovery.effectVisible)
        throw new UnknownOutcome(record.hash);
      if (!receipt) {
        const found = await replacement();
        if (found === "replaced") throw fail(new ReplacedTransaction());
        receipt = found;
      }
      if (!receipt && record.confirmed) {
        const { nonce } = parseTransaction(record.raw);
        const final = await client.getBlock({ blockTag: "finalized" });
        if (
          nonce === undefined ||
          !record.minedBlock ||
          final.number < BigInt(record.minedBlock) ||
          !recovery.noEffect ||
          !(await recovery.noEffect(final.number)) ||
          (await client.getTransactionCount({
            address: accountFor(session).address,
            blockNumber: final.number,
          })) > nonce
        )
          throw new UnknownOutcome(record.hash);
      }
      if (!receipt && recovery.allowReprice)
        record = await repriced(config, session, record, persist);
    }
    if (!receipt) {
      let broadcastError: unknown;
      try {
        await client.sendRawTransaction({ serializedTransaction: record.raw });
      } catch (error) {
        broadcastError = error;
      }
      receipt = await minedVersion();
      // A retry of a transaction still in the mempool gets "already known". Wait for it instead.
      const known =
        Boolean(receipt) ||
        !broadcastError ||
        (await client
          .getTransaction({ hash: record.hash })
          .then(() => true)
          .catch(() => false));
      if (!known) {
        const found = await replacement();
        if (found === "replaced") throw fail(new ReplacedTransaction());
        if (!found) throw new BroadcastUnavailable(broadcastError);
        receipt = found;
      }
      receipt ??= await client.waitForTransactionReceipt({
        hash: record.hash,
        confirmations: 1,
        timeout: 90_000,
      });
    }
    // viem may return a replacement receipt. Apply the same threshold to
    // any saved version found while resolving that replacement.
    if (!versions().includes(receipt.transactionHash)) {
      const found = await replacement();
      if (found === "replaced") throw fail(new ReplacedTransaction());
      if (!found) throw new UnknownOutcome(record.hash);
      receipt = found;
    }
    receipt = await confirmed(config, receipt);
    if (!versions().includes(receipt.transactionHash))
      throw new UnknownOutcome(record.hash);
  } catch (error) {
    if (
      error instanceof BroadcastUnavailable ||
      error instanceof RevertedTransaction
    )
      throw error;
    throw new UnknownOutcome(record.hash);
  }
  if (receipt.status === "reverted" && !recovery.effectVisible)
    throw fail(new RevertedTransaction());
  if (receipt.status !== "success") throw new UnknownOutcome(record.hash);
  record.minedHash = receipt.transactionHash;
  record.minedBlock = receipt.blockNumber?.toString();
  if (receipt.blockNumber > BigInt(session.stateBlock ?? "0"))
    session.stateBlock = receipt.blockNumber.toString();
  record.confirmed = true;
  persist();
  return receipt;
}

/** Broadcast hashes are candidates only. Evidence needs one successful receipt. */
export async function minedHash(config: Deployment, candidates: Hex[]) {
  const client = publicClient(config);
  const winners: Hex[] = [];
  for (const hash of new Set(candidates)) {
    try {
      const receipt = await confirmed(
        config,
        await client.getTransactionReceipt({ hash }),
      );
      if (receipt.transactionHash === hash && receipt.status === "success")
        winners.push(hash);
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError))
        throw new Error("Could not verify the scenario transaction.");
    }
  }
  if (winners.length !== 1)
    throw new Error("Expected one successful transaction for this step.");
  return winners[0]!;
}

/**
 * The receipt once its block reaches the network's confirmation tag. On Monad, `latest`
 * is a proposed block, so the client waits until the `safe` (voted) block includes it,
 * then reads the receipt again: a proposed block that was dropped has no receipt.
 */
async function confirmed(config: Deployment, receipt: TransactionReceipt) {
  if (networkFor(config.chainId).confirmation === "latest") return receipt;
  const client = publicClient(config);
  let current = receipt;
  for (let wait = 0; wait < 60; wait++) {
    const safe = await client.getBlock({ blockTag: "safe" });
    if (safe.number >= current.blockNumber) {
      // A dropped proposal can put the transaction in a later block, so the receipt
      // counts only once the safe block reaches the block that it names now.
      const again = await client.getTransactionReceipt({
        hash: receipt.transactionHash,
      });
      if (again.transactionHash !== receipt.transactionHash)
        throw new UnknownOutcome(receipt.transactionHash);
      if (safe.number >= again.blockNumber) return again;
      current = again;
    }
    await delay(networkFor(config.chainId).pollingInterval);
  }
  throw new UnknownOutcome(receipt.transactionHash);
}

/**
 * Signs the same transaction again with higher fees when it cannot be mined soon: its fee
 * cap is below the current base fee, or its priority fee is below the current estimate.
 * It keeps the nonce, so only one version can succeed.
 */
async function repriced(
  config: Deployment,
  session: Session,
  record: Record,
  persist: () => void,
) {
  const saved = parseTransaction(record.raw);
  const { maxFeePerGas, maxPriorityFeePerGas } = saved;
  if (
    saved.type !== "eip1559" ||
    maxFeePerGas === undefined ||
    maxPriorityFeePerGas === undefined
  )
    return record;
  const [block, fees] = await Promise.all([
    publicClient(config).getBlock({ blockTag: "latest" }),
    publicClient(config).estimateFeesPerGas(),
  ]);
  const belowBase =
    block.baseFeePerGas !== null &&
    block.baseFeePerGas !== undefined &&
    maxFeePerGas < block.baseFeePerGas;
  // The priority fee estimate varies from call to call, so only a tip more than 10%
  // below it counts as too low.
  const lowTip = maxPriorityFeePerGas * 11n < fees.maxPriorityFeePerGas * 10n;
  if (!belowBase && !lowTip) return record;
  // Nodes accept a same-nonce replacement only with both fees at least 10% higher.
  const bump = (old: bigint, next: bigint) =>
    next > (old * 11n) / 10n ? next : (old * 11n) / 10n + 1n;
  const raw = await accountFor(session).signTransaction({
    chainId: config.chainId,
    type: "eip1559",
    to: saved.to!,
    data: saved.data,
    value: saved.value,
    nonce: saved.nonce!,
    gas: saved.gas!,
    maxFeePerGas: bump(maxFeePerGas, fees.maxFeePerGas),
    maxPriorityFeePerGas: bump(maxPriorityFeePerGas, fees.maxPriorityFeePerGas),
  });
  record.earlier = [record.hash, ...(record.earlier ?? [])];
  record.raw = raw;
  record.hash = keccak256(raw);
  persist(); // The new version is saved before broadcast, like the first.
  return record;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
