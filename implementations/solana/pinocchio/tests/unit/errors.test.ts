import { describe, expect, it } from "vitest";
import {
  address,
  getSolanaErrorFromTransactionError,
  SolanaError,
  SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
} from "@solana/kit";
import { instructionFailure, readableError } from "../../src/chain/errors";

const httpError = (statusCode: number) =>
  new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(),
    message: "Error",
    statusCode,
  });

describe("RPC failures", () => {
  it("names rate limits and outages", () => {
    expect(readableError(httpError(429))).toMatch(/rate-limiting/);
    expect(readableError(httpError(503))).toMatch(/temporarily unavailable/);
    expect(readableError(httpError(403))).toMatch(/could not complete/);
  });

  it("does not show SDK error codes", () => {
    const error = new SolanaError(
      SOLANA_ERROR__JSON_RPC__SERVER_ERROR_NODE_UNHEALTHY,
      { numSlotsBehind: 10 },
    );
    expect(readableError(error)).toMatch(/could not complete/);
  });

  it("names a missing account instead of an RPC failure", () => {
    const error = new SolanaError(SOLANA_ERROR__ACCOUNTS__ACCOUNT_NOT_FOUND, {
      address: address("11111111111111111111111111111111"),
    });
    expect(readableError(error)).toMatch(/was not found/);
  });

  it("explains a failed fetch and hides any message with a URL", () => {
    expect(readableError(new TypeError("Failed to fetch"))).toMatch(
      /could not complete/,
    );
    expect(
      readableError(new Error("POST https://rpc.example/?api-key=secret")),
    ).not.toContain("secret");
  });

  it("keeps the chain module's own messages", () => {
    expect(readableError(new Error("Not enough demo credits."))).toBe(
      "Not enough demo credits.",
    );
  });
});

describe("on-chain failures", () => {
  // Kit turns the RPC's transaction error into a `SolanaError`, as for a real failure.
  const failure = (error: unknown, index = 1) =>
    getSolanaErrorFromTransactionError({ InstructionError: [index, error] });
  const custom = (code: number, index = 1) => failure({ Custom: code }, index);
  it("names the program's own errors from any instruction", () => {
    expect(instructionFailure(custom(6008))).toBe(
      "This request has already been resolved. Refresh its status.",
    );
    expect(instructionFailure(custom(6005), 1)).toContain("already recorded");
    expect(instructionFailure(custom(6001), 0)).toBe(
      "Choose a registered PayMVC account.",
    );
  });
  it("explains a page that another transaction moved first", () => {
    expect(instructionFailure(failure("InvalidSeeds"), 1)).toContain(
      "Another transaction changed the same data first",
    );
  });
  it("names the errors of the programs that the PayMVC instruction calls", () => {
    expect(instructionFailure(custom(1), 1)).toBe(
      "Not enough demo credits or SOL for this step. Nothing changed.",
    );
  });
  it("leaves errors from other instructions to the general message", () => {
    // Instruction 0 is the token account creation.
    expect(instructionFailure(custom(1, 0), 1)).toBeUndefined();
    expect(instructionFailure(failure("InvalidSeeds", 0), 1)).toBeUndefined();
    expect(instructionFailure(custom(1))).toBeUndefined();
  });
  it("leaves unknown failures to the general message", () => {
    expect(instructionFailure(custom(4242), 1)).toBeUndefined();
    expect(instructionFailure(custom(0), 1)).toBeUndefined();
    expect(instructionFailure(new Error("other"))).toBeUndefined();
  });
});
