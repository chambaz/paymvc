import { isDeepStrictEqual } from "node:util";

const walletSteps = [
  "a register",
  "b register",
  "a send 7",
  "b request 20",
  "a approve 20",
  "b request 5",
  "a decline 5",
  "a request 9",
  "b approve 9",
  "b external transfer 3",
];
const transfers = [
  "send7",
  "request20",
  "approve20",
  "request5",
  "decline5",
  "request9",
  "approve9",
  "external3",
];
const funded = ["fund-a", "register-a", "fund-b", "register-b", ...transfers];
const solana = walletSteps.map((step) => step.replace(" ", ":"));
const steps = {
  "ethereum-foundry": walletSteps,
  "solana-anchor": solana,
  "solana-pinocchio": solana,
  "aptos-move": funded,
  "thruput-rust": funded,
  "sui-move": ["register-a", "register-b", ...transfers],
  "stellar-soroban": [
    "register-a",
    "register-b",
    "send-7",
    "request-20",
    "approve-20",
    "request-5",
    "decline-5",
    "request-9",
    "approve-9",
    "external-transfer-3",
  ],
};

function validHash(implementation, hash) {
  if (implementation === "stellar-soroban")
    return /^(?!0{64}$)[a-f0-9]{64}$/i.test(hash);
  if (implementation === "ethereum-foundry" || implementation === "aptos-move")
    return /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(hash);
  // Base58 preserves leading zero bytes as "1". Check the decoded width.
  const width = implementation.startsWith("solana-") ? 64 : 32;
  if (!hash || hash.length > 88) return false;
  let value = 0n;
  for (const char of hash) {
    const digit =
      "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".indexOf(
        char,
      );
    if (digit < 0) return false;
    value = value * 58n + BigInt(digit);
  }
  return (
    value !== 0n &&
    /^1*/.exec(hash)[0].length + Math.ceil(value.toString(16).length / 2) ===
      width
  );
}

export const hashKey = (hash) =>
  /^(?:0x)?[a-f0-9]{64}$/i.test(hash) ? hash.toLowerCase() : hash;

export function checkProof(evidence, run, revision, seen) {
  const { implementation, network, deployment } = evidence;
  // Historical files predate per-run identity. Never accept them for release.
  if (
    (revision || "network" in run || "deployment" in run) &&
    (run.network !== network || !isDeepStrictEqual(run.deployment, deployment))
  )
    return "wrong network or deployment";
  if (revision && run.revision !== revision) return "wrong tested revision";
  if (run.result !== "passed")
    return revision ? "scenario did not pass" : undefined;
  const expected = steps[implementation];
  if (!expected || run.transactions.length !== expected.length)
    return "incomplete scenario";
  for (const [i, { step, hash }] of run.transactions.entries()) {
    if (step !== expected[i]) return `expected step ${expected[i]}`;
    if (!validHash(implementation, hash))
      return `invalid transaction for ${step}`;
    if (seen.has(hashKey(hash))) return `reused transaction for ${step}`;
    seen.add(hashKey(hash));
  }
}
