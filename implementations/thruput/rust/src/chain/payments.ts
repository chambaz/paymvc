import {
  addressFromBase58,
  fixedBytes,
  fromHex0x,
  gasAmount,
  toBase58,
  toHex0x,
  type Invocation,
} from "@thruputchain/client";
import { ERC20, ERC20Metadata } from "./generated/credits";
import { PayMVC, type paymvc } from "./generated/paymvc";
import {
  clientFor,
  formatNative,
  normalizeAddress,
  type Client,
  type Deployment,
} from "./config";
import {
  accountFor,
  confirmedHeight,
  parseAmount,
  type Intent,
  type Session,
} from "./session";
import { transact, type Effect } from "./transactions";

const app = PayMVC.v0_1;
const token = ERC20.v0_1;
/*
 * Gas budgets, with headroom over measured use. Whole wallet transactions on
 * hog-devnode 0.1.37 used: register 204k, a first send 371k, request 207k,
 * approve 214k, decline 49k. Each total bounds every call within it.
 */
/** Gas for one PayMVC call, including its call into the token. */
export const CALL_GAS = gasAmount(1_000_000n);
/** Gas for one token allowance change. */
export const ALLOWANCE_GAS = gasAmount(500_000n);
/** Native-token base units a new wallet needs before registration: 10 native tokens. */
const FUNDING_REQUIRED = 100_000_000n;
/** The contract's largest `activity` page. A page must fit the runtime's return buffer. */
const ACTIVITY_PAGE = 5n;
/** Six profiles fill five contacts even when one is the owner. */
const PROFILE_PAGE = 6n;

export class FundingRequired extends Error {
  constructor(c: Deployment) {
    super(
      `Fund this wallet with at least ${formatNative(c, FUNDING_REQUIRED)} native tokens, then start your demo.`,
    );
  }
}

/** The stable row ID of an entry: its key `(from, operation)`. */
export const entryId = (from: string, operation: string) =>
  `${from}:${operation}`;
function parseEntryId(id: string) {
  const [from, operation] = id.split(":");
  return {
    from: addressFromBase58(normalizeAddress(from ?? "")),
    operation: fixedBytes(fromHex0x(operation ?? ""), 32),
  };
}

/** Verifications in this page, by deployment. The contracts cannot change. */
const verified = new Map<string, Promise<Client>>();
const deploymentId = (c: Deployment) =>
  `${c.networkHash}:${c.address}:${c.contractHash}:${c.credits}:${c.creditsHash}:${c.rpcUrl}`;

/**
 * Checks the network, both contract code hashes, the token that PayMVC binds, and its
 * zero decimals, once per page load and again after any failed read or write. A failed
 * check is retried on the next call.
 */
export function verifyDeployment(c: Deployment) {
  const id = deploymentId(c);
  let check = verified.get(id);
  if (!check) {
    check = checkDeployment(c).catch((error: unknown) => {
      verified.delete(id);
      throw error;
    });
    verified.set(id, check);
  }
  return check;
}

/**
 * Runs `task` with a verified client. Futurenet can reset, so a failed task drops the
 * cached verification, and the next call checks the network again.
 */
async function withDeployment<T>(
  c: Deployment,
  task: (client: Client) => Promise<T>,
) {
  try {
    return await task(await verifyDeployment(c));
  } catch (error) {
    verified.delete(deploymentId(c));
    throw error;
  }
}

async function checkDeployment(c: Deployment) {
  const client = await clientFor(c);
  // SDK discovery reads getServerLimits. Keep each count and its companion
  // view in a single snapshot, even on endpoints with small batch limits.
  if ((client.discovery.limits?.simulationBatch?.maxInvocations ?? 0) < 2)
    throw new Error("This RPC must support at least two views per batch.");
  const address = addressFromBase58(c.address);
  const credits = addressFromBase58(c.credits);
  const [network, paymvcCode, creditsCode, { results }] = await Promise.all([
    client.getNetworkInfo(),
    client.getContractDeployment({ address }),
    client.getContractDeployment({ address: credits }),
    client.readViews({
      calls: [
        app.credits.viewRequest({ address }),
        ERC20Metadata.v0_1.decimals.viewRequest({ address: credits }),
      ],
    }),
  ]);
  if (toBase58(network.networkHash) !== c.networkHash)
    throw new Error(
      "The network changed. This saved deployment cannot be used.",
    );
  const [boundToken, decimals] = results;
  if (
    paymvcCode.deployment?.hash === undefined ||
    toBase58(paymvcCode.deployment.hash) !== c.contractHash ||
    boundToken!.kind !== "return" ||
    toBase58(boundToken!.value) !== c.credits
  )
    throw new Error("The PayMVC contract was not found at the saved address.");
  if (
    creditsCode.deployment?.hash === undefined ||
    toBase58(creditsCode.deployment.hash) !== c.creditsHash ||
    decimals!.kind !== "return" ||
    decimals!.value !== 0n
  )
    throw new Error("The credits token does not match this deployment.");
  return client;
}

export async function fundingBudget(c: Deployment, owner: string) {
  return withDeployment(c, async (client) => {
    const balance = await client.getBalance({
      address: addressFromBase58(owner),
    });
    return { balance: balance.rawBalance, required: FUNDING_REQUIRED };
  });
}

export async function readContacts(c: Deployment, s: Session, start: bigint) {
  return withDeployment(c, async (client) => {
    const address = addressFromBase58(c.address);
    const owner = accountFor(s).address;
    const { results } = await client.readViews({
      calls: [
        app.profileCount.viewRequest({ address }),
        app.profiles.viewRequest({
          address,
          args: { start, limit: PROFILE_PAGE },
        }),
      ],
    });
    const [count, page] = results;
    if (count!.kind !== "return" || page!.kind !== "return")
      throw new Error("Contacts are unavailable.");
    // The page holds six entries, so it fills five contacts even when one is
    // the owner. The owner's entry is consumed wherever it appears; the loop
    // stops at the first contact that does not fit. This never skips a contact
    // and never leaves only the owner for the next page.
    const addresses: string[] = [];
    let next = start;
    for (const entry of page!.value) {
      const text = toBase58(entry);
      if (text !== owner) {
        if (addresses.length === 5) break;
        addresses.push(text);
      }
      next++;
    }
    return { addresses, next: next < count!.value ? next : undefined };
  });
}

type ChainEntry = paymvc.v0_1.implementation.Entry;
function displayEntry(entry: ChainEntry) {
  const from = toBase58(entry.from);
  const operation = toHex0x(entry.operation);
  return {
    id: entryId(from, operation),
    from,
    to: toBase58(entry.to),
    operation,
    amount: entry.amount,
    kind: Number(entry.kind),
    state: Number(entry.state),
  };
}
export type DisplayEntry = ReturnType<typeof displayEntry>;

/**
 * Read the balance and the newest `limit` activity entries. `before` is an
 * absolute history index, so a new entry never shifts a later page.
 */
export async function readDashboard(
  c: Deployment,
  s: Session,
  limit = 50,
  cursor?: bigint,
) {
  return withDeployment(c, async (client) => {
    const address = addressFromBase58(c.address);
    const owner = addressFromBase58(accountFor(s).address);
    const head = await client.readViews({
      minStateBlockHeight: confirmedHeight(s),
      calls: [
        token.getBalanceOf.viewRequest({
          address: addressFromBase58(c.credits),
          args: { addr: owner },
        }),
        app.activityCount.viewRequest({ address, args: { account: owner } }),
      ],
    });
    const [balance, count] = head.results;
    if (balance!.kind !== "return" || count!.kind !== "return")
      throw new Error("Account reads are unavailable.");
    const pages = [];
    let before = cursor ?? count!.value;
    let remaining = BigInt(limit);
    while (before > 0n && remaining > 0n) {
      const size = remaining < ACTIVITY_PAGE ? remaining : ACTIVITY_PAGE;
      pages.push(
        app.activity.viewRequest({
          address,
          args: { account: owner, before, limit: size },
        }),
      );
      before = before > size ? before - size : 0n;
      remaining -= size;
    }
    const entries: DisplayEntry[] = [];
    const limits = client.discovery.limits!;
    const batch = limits.simulationBatch!;
    // Every activity request has the same fixed-width arguments. An omitted
    // gas limit counts as maxSimulationGas against the aggregate RPC budget.
    const size = pages.length
      ? Math.min(
          batch.maxInvocations,
          Math.floor(
            batch.maxCalldataBytes / pages[0]!.request.calldata.length,
          ),
          Number(batch.maxGas / limits.maxSimulationGas),
        )
      : 0;
    if (pages.length && size < 1)
      throw new Error("This RPC cannot read activity pages.");
    for (let i = 0; i < pages.length; i += size) {
      const calls = pages.slice(i, i + size);
      const { results } = await client.readViews({
        minStateBlockHeight: head.stateBlockHeight,
        calls,
      });
      for (const page of results) {
        if (page.kind !== "return") throw new Error("Activity is unavailable.");
        entries.push(...page.value.map(displayEntry));
      }
    }
    return { balance: balance!.value, count: count!.value, entries };
  });
}

export function payments(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: (message: string) => void,
) {
  const address = addressFromBase58(c.address);
  const credits = addressFromBase58(c.credits);
  const owner = addressFromBase58(accountFor(s).address);
  /** Allow PayMVC to move exactly `amount` of this wallet's credits. */
  const allow = (amount: bigint) =>
    token.adjustAllowance.invocation(credits, ALLOWANCE_GAS, {
      spender: address,
      difference: amount,
    });
  return {
    async setup() {
      return withDeployment(c, async (client) => {
        const isRegistered = async (minStateBlockHeight: bigint) =>
          (
            await app.registered.view({
              client,
              address,
              args: { account: owner },
              minStateBlockHeight,
            })
          ).value;
        // Only a new registration needs funds. A saved one is reconciled first,
        // whatever the current balance is.
        if (!s.journal.registration) {
          const budget = await fundingBudget(c, accountFor(s).address);
          if (budget.balance < budget.required) throw new FundingRequired(c);
        }
        await transact(
          c,
          s,
          persist,
          progress,
          "registration",
          client,
          [app.register.invocation(address, CALL_GAS)],
          async (height) =>
            (await isRegistered(height)) ? "matched" : "absent",
        );
        s.ready = true;
        persist();
      });
    },
    async execute(intent: Intent) {
      return withDeployment(c, async (client) => {
        const amount = parseAmount(intent.amount);
        const recipient = addressFromBase58(normalizeAddress(intent.recipient));
        const creating =
          intent.action === "send" || intent.action === "request";
        // A new entry is keyed by this wallet and the intent's operation. A
        // resolution targets the request named by the intent's row ID.
        const key = creating
          ? {
              from: owner,
              operation: fixedBytes(fromHex0x(intent.operation), 32),
            }
          : parseEntryId(intent.id);
        // A payment allows PayMVC to move exactly its amount, in the same
        // atomic wallet transaction.
        const calls: Invocation[] =
          intent.action === "send"
            ? [
                allow(amount),
                app.send.invocation(address, CALL_GAS, {
                  to: recipient,
                  amount,
                  operation: key.operation,
                }),
              ]
            : intent.action === "request"
              ? [
                  app.request.invocation(address, CALL_GAS, {
                    payer: recipient,
                    amount,
                    operation: key.operation,
                  }),
                ]
              : intent.action === "approve"
                ? [
                    allow(amount),
                    app.approve.invocation(address, CALL_GAS, key),
                  ]
                : [app.decline.invocation(address, CALL_GAS, key)];
        const entry = async (minStateBlockHeight: bigint) =>
          (
            await app.entry.view({
              client,
              address,
              args: key,
              minStateBlockHeight,
            })
          ).value;
        const label = `${intent.operation}:${intent.action}`;
        // Checks the contract's rules before signing, so that a write that must
        // fail is never sent. A saved transaction is reconciled instead,
        // whatever the current state is.
        if (!s.journal[label]) {
          const height = confirmedHeight(s);
          if (creating) {
            const { value: registered } = await app.registered.view({
              client,
              address,
              args: { account: recipient },
              minStateBlockHeight: height,
            });
            if (!registered)
              throw new Error("Choose a different, registered PayMVC account.");
          } else {
            const request = await entry(height);
            if (!request)
              throw new Error(
                "This request was not found. Refresh and try again.",
              );
            if (toBase58(request.to) !== accountFor(s).address)
              throw new Error(
                "Only the requested payer can respond to this request.",
              );
            if (request.state !== 0n)
              throw new Error(
                "This request has already been resolved. Refresh its status.",
              );
            if (
              request.kind !== 1n ||
              request.amount !== amount ||
              toBase58(request.from) !== intent.recipient
            )
              throw new Error(
                "This request does not match the chain. Refresh and try again.",
              );
          }
          if (intent.action === "send" || intent.action === "approve") {
            const { value: balance } = await token.getBalanceOf.view({
              client,
              address: credits,
              args: { addr: owner },
              minStateBlockHeight: height,
            });
            if (balance < amount)
              throw new Error(
                "Not enough demo credits. No payment was completed.",
              );
          }
        }
        const checkEffect = async (height: bigint): Promise<Effect> => {
          const value = await entry(height);
          if (!value) return creating ? "absent" : "unknown";
          if (
            value.amount !== amount ||
            ![0n, 1n, 2n].includes(value.state) ||
            toHex0x(value.operation) !== toHex0x(key.operation) ||
            toBase58(creating ? value.from : value.to) !== toBase58(owner) ||
            toBase58(creating ? value.to : value.from) !== intent.recipient ||
            value.kind !== (intent.action === "send" ? 0n : 1n)
          )
            return "unknown";
          if (intent.action === "send")
            return value.state === 1n ? "matched" : "unknown";
          // A newly created request may already have been resolved.
          if (intent.action === "request") return "matched";
          if (value.state === 0n) return "absent";
          if (value.state === 1n)
            return intent.action === "approve" ? "matched" : "paid";
          return intent.action === "decline" ? "matched" : "declined";
        };
        await transact(
          c,
          s,
          persist,
          progress,
          label,
          client,
          calls,
          checkEffect,
        );
      });
    },
  };
}
