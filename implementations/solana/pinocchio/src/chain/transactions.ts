import { updateOrAppendSetComputeUnitLimitInstruction } from "@solana-program/compute-budget";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  signature,
  type Base64EncodedWireTransaction,
  type Instruction,
  isSolanaError,
  getSolanaErrorFromTransactionError,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import { rpc, type Deployment } from "./config";
import { instructionFailure } from "./errors";
import { signerFor, type Session } from "./session";

export class UnknownOutcome extends Error {
  constructor(public hash: string) {
    super(
      "Outcome unknown. Recheck the original transaction before continuing.",
    );
  }
}
/** The transaction landed and failed, so nothing changed. `slot` is where it landed. */
export class RevertedTransaction extends Error {
  constructor(
    public slot?: bigint,
    message = "The transaction failed on-chain, so nothing changed.",
  ) {
    super(message);
  }
}
/**
 * Simulation showed that the transaction would fail, so nothing was signed. `slot` is
 * the state the simulation read, so the caller can check whether an earlier attempt
 * already made the change.
 */
export class SimulationFailed extends Error {
  constructor(
    public slot: bigint,
    message = "This step would fail on chain, so nothing was signed. Refresh and try again.",
  ) {
    super(message);
  }
}
/** Compute-unit headroom over the simulated use, for small differences at execution. */
const COMPUTE_HEADROOM = 1.1;
/** The most compute units a transaction can request: the limit while simulating. */
const MAX_COMPUTE_UNITS = 1_400_000;
export class ExpiredTransaction extends Error {
  constructor() {
    super(
      "The transaction expired without confirmation. Retry the saved operation.",
    );
  }
}
export type Progress = (message: string) => void;

export class BroadcastUnavailable extends Error {
  constructor(error: unknown) {
    super(
      isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) &&
        error.context.statusCode === 429
        ? "The RPC is busy. Progress saved. Please retry."
        : "The RPC could not confirm submission. Progress saved. Retry to check the saved transaction.",
    );
  }
}

export class ResultPending extends Error {
  constructor() {
    super("The network is still updating this result. Your progress is saved.");
  }
}

/**
 * Persist signed bytes before broadcast. Return a lower bound for the effect read:
 * the confirmation slot, or the finalized bank where expiry was checked.
 */
export async function transact(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: Progress,
  label: string,
  instructions: () => Promise<Instruction[]>,
  /**
   * The newest slot that `instructions` read. The simulation waits for a node at or
   * after it, so a lagging node cannot fail a transaction built from newer state.
   */
  readSlot?: () => bigint | undefined,
  // Only a durable effect can distinguish pruned history from a dropped transaction.
  effect?: (
    minContextSlot: bigint,
  ) => Promise<"present" | "absent" | "conflict">,
) {
  const client = rpc(c);
  let record = s.journal[label];
  if (!record) {
    progress("Preparing transaction");
    const signer = await signerFor(s);
    const ixs = await instructions();
    const { context: blockhashContext, value: lifetime } = await client
      .getLatestBlockhash({
        commitment: "confirmed",
        minContextSlot: readSlot?.(),
      })
      .send();
    const draft = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(signer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    // Simulation measures the compute units, and the message requests that many
    // plus headroom instead of the default 200,000 per instruction. A smaller
    // request is easier to schedule. A simulation that fails stops here, before
    // anything is signed or paid for.
    const programIndex = ixs.findIndex((ix) => ix.programAddress === c.program);
    const { context, value: simulation } = await client
      .simulateTransaction(
        getBase64EncodedWireTransaction(
          compileTransaction(
            updateOrAppendSetComputeUnitLimitInstruction(
              MAX_COMPUTE_UNITS,
              draft,
            ),
          ),
        ),
        {
          encoding: "base64",
          sigVerify: false,
          commitment: "confirmed",
          minContextSlot: blockhashContext.slot,
        },
      )
      .send();
    if (simulation.err)
      throw new SimulationFailed(
        context.slot,
        instructionFailure(
          getSolanaErrorFromTransactionError(simulation.err),
          programIndex,
        ),
      );
    const message = updateOrAppendSetComputeUnitLimitInstruction(
      Math.ceil(Number(simulation.unitsConsumed) * COMPUTE_HEADROOM),
      draft,
    );
    const tx = await signTransactionMessageWithSigners(message);
    record = {
      raw: getBase64EncodedWireTransaction(tx),
      hash: getSignatureFromTransaction(tx),
      lastValidBlockHeight: String(lifetime.lastValidBlockHeight),
      confirmed: false,
      programIndex: programIndex >= 0 ? programIndex : undefined,
    };
    s.journal[label] = record;
  }
  persist();
  progress("Waiting for confirmation");
  const hash = signature(record.hash);
  const lookupAt = async () =>
    client
      .getSignatureStatuses([hash], { searchTransactionHistory: true })
      .send();
  const lookup = async () => (await lookupAt()).value[0];
  /** Settle a `confirmed` status: record success, or clear the journal and throw on a landed failure. */
  const settle = (status: Awaited<ReturnType<typeof lookup>>) => {
    if (
      status?.confirmationStatus !== "confirmed" &&
      status?.confirmationStatus !== "finalized"
    )
      return undefined;
    if (status.err) {
      delete s.journal[label];
      persist();
      throw new RevertedTransaction(
        status.slot,
        instructionFailure(
          getSolanaErrorFromTransactionError(status.err),
          record.programIndex,
        ),
      );
    }
    record.confirmed = true;
    persist();
    return status.slot;
  };
  // Poll every 2 s and resend the saved bytes at most every 5 s. A failed read
  // proves nothing: keep waiting until the time limit, then report it unknown.
  const poll = c.network === "localnet" ? 100 : 2_000;
  const started = Date.now();
  let sentAt = -Infinity;
  // A blockhash lives about 150 blocks (60 to 90 s with skipped slots), and
  // finalization trails by about 13 s, so the wait usually outlasts a proof of expiry.
  while (Date.now() - started < 120_000) {
    // `undefined` means the read failed; `null` means no transaction was found.
    const landed = settle(await lookup().catch(() => undefined));
    if (landed !== undefined) return landed;
    // Both numbers must describe the same bank, even behind a load balancer.
    const bank = await client
      .getEpochInfo({ commitment: "finalized" })
      .send()
      .catch(() => undefined);
    if (bank && bank.blockHeight > BigInt(record.lastValidBlockHeight)) {
      const final = await lookupAt().catch(() => undefined);
      const found = settle(final?.value[0]);
      if (found !== undefined) return found;
      if (
        final?.value[0] === null &&
        final.context.slot >= bank.absoluteSlot &&
        effect
      ) {
        const result = await effect(bank.absoluteSlot).catch(() => undefined);
        if (result === "present") return bank.absoluteSlot;
        if (
          (result === "absent" || result === "conflict") &&
          !record.confirmed
        ) {
          delete s.journal[label];
          if (result === "conflict") {
            if (s.intent?.operation === label) s.intent = null;
            persist();
            throw new Error(
              "The other response already resolved this request. Refresh to see its final state.",
            );
          }
          persist();
          throw new ExpiredTransaction();
        }
      }
    } else if (bank && Date.now() - sentAt >= 5_000) {
      sentAt = Date.now();
      try {
        // Skip preflight so the saved bytes can land even if they will fail.
        // A landed failure proves the outcome on-chain; a preflight rejection
        // proves nothing and leaves the saved transaction unresolved until expiry.
        // Inputs and balances are checked before signing to avoid wasted fees.
        await client
          .sendTransaction(record.raw as Base64EncodedWireTransaction, {
            encoding: "base64",
            skipPreflight: true,
            maxRetries: 0n,
          })
          .send();
      } catch (error) {
        // A rejected response does not prove absence. Reconcile before reporting it.
        const found = settle(await lookup().catch(() => undefined));
        if (found !== undefined) return found;
        throw new BroadcastUnavailable(error);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  throw new UnknownOutcome(record.hash);
}
