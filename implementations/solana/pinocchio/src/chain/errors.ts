import {
  isSolanaError,
  SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__INSTRUCTION_ERROR__INVALID_SEEDS,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import {
  PAYMVC_ERROR__ALREADY_REGISTERED,
  PAYMVC_ERROR__INVALID_AMOUNT,
  PAYMVC_ERROR__INVALID_OPERATION,
  PAYMVC_ERROR__INVALID_PARTICIPANTS,
  PAYMVC_ERROR__NOT_FOUND,
  PAYMVC_ERROR__NOT_PENDING,
  PAYMVC_ERROR__NOT_REGISTERED,
  PAYMVC_ERROR__OPERATION_USED,
  PAYMVC_ERROR__UNAUTHORIZED,
} from "./generated";

/** Messages for the program's `PayError` codes, from the generated client. */
const payErrors: Record<number, string> = {
  [PAYMVC_ERROR__ALREADY_REGISTERED]:
    "This wallet is already registered. Refresh to continue.",
  [PAYMVC_ERROR__NOT_REGISTERED]: "Choose a registered PayMVC account.",
  [PAYMVC_ERROR__INVALID_PARTICIPANTS]:
    "Choose a different, registered PayMVC account.",
  [PAYMVC_ERROR__INVALID_AMOUNT]: "Enter a whole amount from 1 to 1,000,000.",
  [PAYMVC_ERROR__INVALID_OPERATION]:
    "The operation ID is invalid. Start the operation again.",
  [PAYMVC_ERROR__OPERATION_USED]:
    "This was already recorded. Refresh to see it.",
  [PAYMVC_ERROR__NOT_FOUND]:
    "This request was not found. Refresh and try again.",
  [PAYMVC_ERROR__UNAUTHORIZED]:
    "Only the requested payer can respond to this request.",
  [PAYMVC_ERROR__NOT_PENDING]:
    "This request has already been resolved. Refresh its status.",
};

/**
 * The message for an instruction error, from a simulation or a landed transaction.
 * Kit turns both into the same `SolanaError`. The program's codes start at 6000, so
 * they are unique. Other errors can come from any instruction in the transaction, so
 * they are read only from the PayMVC instruction (`programIndex`).
 */
export function instructionFailure(
  error: unknown,
  programIndex?: number,
): string | undefined {
  if (
    isSolanaError(error, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) &&
    payErrors[error.context.code]
  )
    return payErrors[error.context.code];
  if (
    !isSolanaError(error) ||
    !("index" in error.context) ||
    error.context.index !== programIndex
  )
    return undefined;
  // A directory or activity page that the client derived from a count that another
  // transaction moved across a page boundary. The program raises `InvalidSeeds` for any
  // account that is not the one it needs, but this client derives all those accounts
  // itself, so only a stale page reaches this message.
  if (isSolanaError(error, SOLANA_ERROR__INSTRUCTION_ERROR__INVALID_SEEDS))
    return "Another transaction changed the same data first, so this one failed and nothing changed. Retry.";
  // SPL Token's InsufficientFunds, or the System Program's lamport shortfall when the
  // program pays rent for a new account.
  if (
    isSolanaError(error, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM) &&
    error.context.code === 1
  )
    return "Not enough demo credits or SOL for this step. Nothing changed.";
  return undefined;
}

/**
 * A fixed message for an RPC failure. SDK messages can hold the endpoint URL, which
 * can hold a provider key, so the user never sees them. The failure can come before
 * anything is signed, so the message does not say that progress is saved: the view
 * shows the recovery actions when an operation is saved.
 */
function rpcFailure(status?: number) {
  if (status === 429)
    return "The RPC is rate-limiting requests. Wait a moment, then retry.";
  if (status && status >= 500)
    return "The RPC is temporarily unavailable. Retry when it responds.";
  return "The RPC could not complete this step. Please retry.";
}

/** True for a browser fetch that failed before any response. */
const networkFailure = (error: Error) =>
  error instanceof TypeError &&
  /fetch|network|load failed/i.test(error.message);

/** True when a message names a URL. It is not shown, because a URL can hold a key. */
const hasUrl = (message: string) => /[a-z][a-z0-9+.-]*:\/\//i.test(message);

/** Turn an error into a short message for the user. Never includes RPC URLs or signed data. */
export function readableError(error: unknown) {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR))
    return rpcFailure(error.context.statusCode);
  // The RPC answered: the account does not exist.
  if (isSolanaError(error, SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND))
    return "A PayMVC account that this step needs was not found. Refresh and try again.";
  // Other SDK errors are codes for developers, not messages for users.
  if (isSolanaError(error)) return rpcFailure();
  if (!(error instanceof Error))
    return "This step could not be completed. Please retry.";
  if (networkFailure(error) || hasUrl(error.message)) return rpcFailure();
  // The chain module's own errors carry user-facing text.
  return error.message;
}
