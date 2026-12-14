import { beginRun } from "../../../../conformance/live-run";
import { readFileSync, writeFileSync } from "node:fs";
import { getTransferCheckedInstruction } from "@solana-program/token";
import { type Address } from "@solana/kit";
import { deploymentKey, pda, rpc } from "../src/chain/config";
import {
  newSession,
  accountFor,
  signerFor,
  operationId,
  type Session,
  type Intent,
} from "../src/chain/session";
import { payments, entryAddress, tokenAddress } from "../src/chain/payments";
import { transact } from "../src/chain/transactions";
import { fund, liveDeployment } from "./live-network";
import { finishRun, writeEvidence, type Step } from "./evidence";

const c = liveDeployment();
const transactions: Step[] = [];

const live = beginRun(deploymentKey(c));
async function user(label: "a" | "b") {
  const path = `${live.dir}/session-${c.genesisHash}-${c.program}-${label}.json`;
  let session: Session;
  try {
    session = JSON.parse(readFileSync(path, "utf8"));
    if (session.version !== 2 || session.deployment !== deploymentKey(c))
      throw new Error("Session deployment mismatch.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    session = await newSession(c);
  }
  const persist = () =>
    writeFileSync(path, JSON.stringify(session), { mode: 0o600 });
  persist();
  const address = accountFor(session).address;
  console.log(`User ${label}: ${address}`);
  return {
    label,
    session,
    persist,
    address,
    app: payments(c, session, persist, console.log),
  };
}
type User = Awaited<ReturnType<typeof user>>;

/**
 * Record the confirmed signature of a journal entry in scenario order. A rerun can find the
 * step already done with no journal record. Then `entry`, the step's entry account, gives
 * the signature: only its creation and its resolution write it, so a send or request is
 * the oldest successful transaction there, and an approve or decline is the second.
 */
async function record(
  user: User,
  step: string,
  journal: string,
  entry?: { account: Address; resolution: boolean },
) {
  let hash = user.session.journal[journal]?.hash;
  if (!hash && entry) {
    const history = await rpc(c)
      .getSignaturesForAddress(entry.account, {
        limit: 10,
        commitment: "confirmed",
      })
      .send();
    // Newest first, so the oldest transaction is last.
    const writes = history.filter((item) => !item.err).reverse();
    hash = writes[entry.resolution ? 1 : 0]?.signature;
  }
  if (!hash) throw new Error(`No transaction found for ${step}.`);
  transactions.push({ step: `${user.label}:${step}`, hash });
}
async function start(user: User) {
  // Setup funding is needed only before the first signature, as in the app.
  if (!Object.keys(user.session.journal).length) await fund(c, user.address);
  await user.app.setup();
  // The registration record stays in the journal, so it needs no fallback.
  await record(user, "register", "register");
}
async function execute(
  user: User,
  other: User,
  label: string,
  action: Intent["action"],
  amount: string,
  id = "",
) {
  const operation = operationId(label);
  await user.app.execute({
    action,
    recipient: other.address,
    amount,
    id,
    operation,
  });
  await record(user, `${action} ${amount}`, operation, {
    account: id
      ? (id as Address)
      : await entryAddress(c, user.address, operation),
    resolution: Boolean(id),
  });
}
async function request(
  requester: User,
  payer: User,
  label: string,
  amount: string,
  action: "approve" | "decline",
) {
  await execute(requester, payer, label, "request", amount);
  const id = await entryAddress(c, requester.address, operationId(label));
  await execute(payer, requester, `${label}:${action}`, action, amount, id);
}

const a = await user("a");
const b = await user("b");
let failure: unknown;
try {
  await start(a);
  await start(b);
  await execute(a, b, "send-7", "send", "7");
  await request(b, a, "request-20", "20", "approve");
  await request(b, a, "request-5", "5", "decline");
  await request(a, b, "request-9", "9", "approve");
  await transact(c, b.session, b.persist, console.log, "external", async () => [
    getTransferCheckedInstruction({
      source: await tokenAddress(c, b.address),
      mint: await pda(c, "mint"),
      destination: await tokenAddress(c, a.address),
      authority: await signerFor(b.session),
      amount: 3n,
      decimals: 0,
    }),
  ]);
  // The external transfer keeps its journal record, so it needs no fallback.
  await record(b, "external transfer 3", "external");
} catch (error) {
  failure = error;
}
const run = await finishRun(
  c,
  { a: a.address, b: b.address },
  transactions,
  failure,
);
await writeEvidence(c, { chain: run });
if (!run.failure) live.finish();
if (run.failure) throw new Error(run.failure);
console.log(`Independent-user ${c.network} scenario passed.`);
