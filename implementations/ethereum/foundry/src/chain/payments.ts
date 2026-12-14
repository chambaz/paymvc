import {
  BaseError,
  ContractFunctionRevertedError,
  encodeFunctionData,
  erc20Abi,
  isAddress,
  keccak256,
  maxUint256,
  parseEther,
  parseSignature,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import {
  chainFor,
  deploymentKey,
  formatNative,
  publicClient,
  type Deployment,
} from "./config";
import { creditsAbi } from "./generated/creditsAbi";
import { paymvcAbi } from "./generated/paymvcAbi";
import { networkFor } from "../networks";
import {
  accountFor,
  parseAmount,
  validateOperation,
  type Session,
  type Intent,
} from "./session";
import {
  transact,
  ResultPending,
  type Progress,
  type Recovery,
} from "./transactions";

/** The Kind and State enums in contracts/PayMVC.sol. */
export const Kind = { Transfer: 0, Request: 1 } as const;
export const State = { Pending: 0, Paid: 1, Declined: 2 } as const;

/** An entry's stable ID: its creator and operation ID, as "from:operation". */
export function entryId(from: Address, operation: Hex) {
  return `${from.toLowerCase()}:${operation.toLowerCase()}`;
}
function parseEntryId(id: string) {
  const [from, operation] = id.split(":") as [Address, Hex];
  return { from, operation };
}

export class FundingRequired extends Error {
  constructor(
    config: Deployment,
    public address: Address,
    required: bigint,
  ) {
    super(
      `Fund this wallet with at least ${formatNative(config, required)} testnet ${chainFor(config).nativeCurrency.symbol}, then check funding again.`,
    );
  }
}

export async function fundingBudget(config: Deployment, address: Address) {
  const client = publicClient(config);
  const [fees, balance] = await Promise.all([
    client.estimateFeesPerGas(),
    client.getBalance({ address }),
  ]);
  // The gas for registration and the four payments of the shared scenario, with a margin.
  const { fundingGas, fundingMinimum } = networkFor(config.chainId);
  const estimated = fees.maxFeePerGas * fundingGas;
  const minimum = parseEther(fundingMinimum);
  return { required: estimated > minimum ? estimated : minimum, balance };
}

/** Deployments that passed verification in this page. The contracts cannot change. */
const verified = new Set<string>();

export async function verifyDeployment(config: Deployment) {
  const key = deploymentKey(config);
  if (verified.has(key)) return;
  const client = publicClient(config);
  const [chain, code, token, decimals] = await Promise.all([
    client.getChainId(),
    client.getCode({ address: config.address }),
    client.readContract({
      address: config.address,
      abi: paymvcAbi,
      functionName: "token",
    }),
    client.readContract({
      address: config.token,
      abi: erc20Abi,
      functionName: "decimals",
    }),
  ]);
  if (
    chain !== config.chainId ||
    !code ||
    keccak256(code) !== config.codeHash ||
    token.toLowerCase() !== config.token.toLowerCase() ||
    decimals !== 0
  )
    throw new Error(
      "Deployment verification failed. Check the network configuration before starting.",
    );
  verified.add(key);
}

/**
 * Reads the entry `(from, operation)`, at `blockNumber` when given. Returns undefined when
 * the contract reverts with NotFound.
 */
export async function readEntry(
  config: Deployment,
  from: Address,
  operation: Hex,
  blockNumber?: bigint,
) {
  try {
    return await publicClient(config).readContract({
      address: config.address,
      abi: paymvcAbi,
      functionName: "entry",
      args: [from, operation],
      ...(blockNumber === undefined
        ? { blockTag: networkFor(config.chainId).confirmation }
        : { blockNumber }),
    });
  } catch (error) {
    const notFound =
      error instanceof BaseError &&
      error.walk(
        (cause) =>
          cause instanceof ContractFunctionRevertedError &&
          cause.data?.errorName === "NotFound",
      );
    if (notFound) return undefined;
    throw error;
  }
}

/**
 * First check the network's confirmation tag. Otherwise read at the receipt's
 * block, so a lagging node cannot hide the result. A node that cannot serve that block,
 * because it has not reached it or no longer keeps its state, leaves the result pending.
 */
async function effectAfter<T, Visible extends T>(
  receipt: TransactionReceipt,
  read: (blockNumber?: bigint) => Promise<T>,
  visible: (value: T) => value is Visible,
): Promise<Visible> {
  const latest = await read().catch(() => undefined);
  if (latest !== undefined && visible(latest)) return latest;
  const value = await read(receipt.blockNumber).catch(() => {
    throw new ResultPending();
  });
  if (!visible(value)) throw new ResultPending();
  return value;
}

export function payments(
  config: Deployment,
  session: Session,
  persist: () => void,
  progress: Progress,
) {
  const client = publicClient(config);
  const account = accountFor(session);
  const owner = account.address;
  /** A saved transaction is never signed again, so `build` runs only for a new one. */
  const tx = async (
    label: string,
    build: () => Hex | Promise<Hex>,
    recovery: Recovery,
  ) =>
    transact(
      config,
      session,
      persist,
      progress,
      label,
      config.address,
      session.journal[label] ? "0x" : await build(),
      0n,
      recovery,
    );
  async function checkBalance(amount: bigint, operation: Hex) {
    if (session.journal[operation]) return;
    const balance = await client.readContract({
      address: config.token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
    });
    if (balance < amount)
      throw new Error("Not enough demo credits. No payment was completed.");
  }
  /** Signs an EIP-2612 permit for the app to take exactly `amount` in the next payment. */
  async function permit(amount: bigint) {
    const [nonce, [, name, version]] = await Promise.all([
      client.readContract({
        address: config.token,
        abi: creditsAbi,
        functionName: "nonces",
        args: [owner],
      }),
      client.readContract({
        address: config.token,
        abi: creditsAbi,
        functionName: "eip712Domain",
      }),
    ]);
    // EVM transactions do not expire, so the permit does not either. Its nonce makes it single-use.
    const deadline = maxUint256;
    const signature = await account.signTypedData({
      domain: {
        name,
        version,
        chainId: config.chainId,
        verifyingContract: config.token,
      },
      types: {
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Permit",
      message: {
        owner,
        spender: config.address,
        value: amount,
        nonce,
        deadline,
      },
    });
    const { r, s, yParity } = parseSignature(signature);
    return [deadline, yParity + 27, r, s] as const;
  }
  async function execute(intent: Intent) {
    await verifyDeployment(config);
    validateOperation(intent.operation);
    const amount = parseAmount(intent.amount);
    if (!isAddress(intent.recipient))
      throw new Error("Choose a registered account.");
    const mismatch = () =>
      new Error("The saved operation does not match its on-chain record.");
    if (intent.action === "send" || intent.action === "request") {
      const { operation, recipient } = intent;
      const read = (block?: bigint) =>
        readEntry(config, owner, operation, block);
      let entry = await read();
      if (!entry) {
        if (intent.action === "send") await checkBalance(amount, operation);
        const receipt = await tx(
          operation,
          async () =>
            intent.action === "send"
              ? encodeFunctionData({
                  abi: paymvcAbi,
                  functionName: "send",
                  args: [
                    recipient,
                    amount,
                    operation,
                    ...(await permit(amount)),
                  ],
                })
              : encodeFunctionData({
                  abi: paymvcAbi,
                  functionName: "request",
                  args: [recipient, amount, operation],
                }),
          { noEffect: async (block) => !(await read(block)) },
        );
        entry = await effectAfter(
          receipt,
          read,
          (found) => found !== undefined,
        );
      } else {
        // A saved receipt and the matching entry suffice even if the RPC
        // no longer serves the receipt. A used nonce alone cannot disprove it.
        const saved = session.journal[operation];
        if (saved && !saved.confirmed)
          await tx(operation, () => "0x", { effectVisible: true });
      }
      if (
        entryId(entry.from, entry.operation) !== entryId(owner, operation) ||
        (intent.action === "send" && entry.state !== State.Paid) ||
        entry.to.toLowerCase() !== recipient.toLowerCase() ||
        entry.amount !== amount ||
        entry.kind !== (intent.action === "send" ? Kind.Transfer : Kind.Request)
      )
        throw mismatch();
    } else {
      const { from, operation } = parseEntryId(intent.id);
      const read = (block?: bigint) =>
        readEntry(config, from, operation, block);
      const entry = await read();
      const saved = session.journal[intent.operation];
      const expected =
        intent.action === "approve" ? State.Paid : State.Declined;
      const matches = (row: NonNullable<typeof entry>) =>
        entryId(row.from, row.operation) === entryId(from, operation) &&
        row.kind === Kind.Request &&
        row.to.toLowerCase() === owner.toLowerCase() &&
        row.from.toLowerCase() === intent.recipient.toLowerCase() &&
        row.amount === amount;
      if (entry && !matches(entry)) throw mismatch();
      if (entry?.state === expected) {
        if (saved && !saved.confirmed)
          await tx(intent.operation, () => "0x", { effectVisible: true });
        return;
      }
      // A reorg can remove the request after signing. A saved revert still
      // settles the attempt; never construct a response to a missing request.
      if (!saved) {
        if (!entry) throw mismatch();
        if (entry.state !== State.Pending)
          throw new Error(
            "This request has already been resolved. Refresh its status.",
          );
        if (intent.action === "approve")
          await checkBalance(amount, intent.operation);
      }
      const receipt = await tx(
        intent.operation,
        async () =>
          intent.action === "approve"
            ? encodeFunctionData({
                abi: paymvcAbi,
                functionName: "approve",
                args: [from, operation, ...(await permit(amount))],
              })
            : encodeFunctionData({
                abi: paymvcAbi,
                functionName: "decline",
                args: [from, operation],
              }),
        {
          noEffect: async (block) => (await read(block))?.state !== expected,
        },
      );
      await effectAfter(
        receipt,
        read,
        (found): found is NonNullable<typeof found> =>
          found?.state === expected && matches(found),
      );
    }
  }
  async function setup() {
    await verifyDeployment(config);
    const read = (blockNumber?: bigint) =>
      client.readContract({
        address: config.address,
        abi: paymvcAbi,
        functionName: "registered",
        args: [owner],
        ...(blockNumber === undefined
          ? { blockTag: networkFor(config.chainId).confirmation }
          : { blockNumber }),
      });
    const saved = session.journal.register;
    const registered = await read();
    if ((saved && !saved.confirmed) || !registered) {
      progress("Checking testnet funding");
      const { required, balance } = await fundingBudget(config, owner);
      if (!session.journal.register && balance < required)
        throw new FundingRequired(config, owner, required);
      progress("Registering your wallet");
      const receipt = await tx(
        "register",
        () => encodeFunctionData({ abi: paymvcAbi, functionName: "register" }),
        {
          effectVisible: registered,
          noEffect: async (block) => !(await read(block)),
        },
      );
      await effectAfter(
        receipt,
        read,
        (registered): registered is true => registered,
      );
    }
    // Membership, directory insertion and allocation are one atomic contract operation.
    session.ready = true;
    persist();
    progress("");
  }
  return { setup, execute };
}

/** Pin all reads in a page to one eligible block. Monad's head is speculative. */
function snapshotBlock(config: Deployment) {
  return publicClient(config).getBlock({
    blockTag: networkFor(config.chainId).confirmation,
  });
}

export async function readContacts(
  config: Deployment,
  session: Session,
  start: bigint,
) {
  const client = publicClient(config);
  const { number: blockNumber } = await snapshotBlock(config);
  const count = await client.readContract({
    address: config.address,
    abi: paymvcAbi,
    functionName: "profileCount",
    blockNumber,
  });
  const page = await client.readContract({
    address: config.address,
    abi: paymvcAbi,
    functionName: "profiles",
    args: [start, 6n],
    blockNumber,
  });
  const owner = accountFor(session).address.toLowerCase();
  // Consume a trailing self entry, but leave the sixth contact for the next page.
  let next = start;
  const addresses: Address[] = [];
  for (const address of page) {
    if (address.toLowerCase() !== owner) {
      if (addresses.length === 5) break;
      addresses.push(address);
    }
    next++;
  }
  return { addresses, next: next < count ? next : undefined };
}

/** Reads the balance and the newest `limit` entries at one block. */
export async function readDashboard(
  config: Deployment,
  session: Session,
  limit: number,
  cursor?: bigint,
) {
  const client = publicClient(config);
  const owner = accountFor(session).address;
  const { number: blockNumber, hash } = await snapshotBlock(config);
  if (blockNumber < BigInt(session.stateBlock ?? "0"))
    throw new Error(
      "The node is behind the last confirmed transaction. Refresh to try again.",
    );
  const [balance, count] = await Promise.all([
    client.readContract({
      address: config.token,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [owner],
      blockNumber,
    }),
    client.readContract({
      address: config.address,
      abi: paymvcAbi,
      functionName: "activityCount",
      args: [owner],
      blockNumber,
    }),
  ]);
  const before = cursor ?? count;
  const shown = before < BigInt(limit) ? before : BigInt(limit);
  // Each page starts below an absolute history index, so pages never overlap.
  const pages = await Promise.all(
    Array.from({ length: Math.ceil(Number(shown) / 50) }, (_, page) =>
      client.readContract({
        address: config.address,
        abi: paymvcAbi,
        functionName: "activity",
        args: [owner, before - BigInt(page * 50), 50n],
        blockNumber,
      }),
    ),
  );
  const entries = pages
    .flat()
    .map((entry) => ({ ...entry, id: entryId(entry.from, entry.operation) }));
  // Before retaining older pages, check that this snapshot is still on the
  // canonical chain. A reorg can undo a resolution without changing the count.
  const isCanonical = async () =>
    (await client.getBlock({ blockNumber })).hash === hash;
  return { balance, count, entries, blockNumber, isCanonical };
}
export type Dashboard = Awaited<ReturnType<typeof readDashboard>>;
export type ActivityEntry = Dashboard["entries"][number];
