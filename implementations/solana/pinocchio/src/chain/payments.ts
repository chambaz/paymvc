import {
  address,
  getAddressDecoder,
  getBase16Encoder,
  getBase64Encoder,
  getU32Decoder,
  getU64Encoder,
  isSome,
  parseBase64RpcAccount,
  type Address,
  type MaybeEncodedAccount,
  type ReadonlyUint8Array,
  type Account,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { SYSTEM_PROGRAM_ADDRESS } from "@solana-program/system";
import {
  decodeToken,
  decodeMint,
  getMintSize,
  AccountState,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTokenSize,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  decodeEntry,
  type Entry,
  getEntryDiscriminatorBytes,
  getProfileDiscriminatorBytes,
  fetchAllActivity,
  fetchAllEntry,
  decodeDirectory,
  decodeMembers,
  decodeProfile,
  getApproveInstructionAsync,
  getDeclineInstructionAsync,
  getRegisterInstructionAsync,
  getRequestInstructionAsync,
  getSendInstructionAsync,
  getActivitySize,
  getEntrySize,
  getMembersSize,
  getProfileSize,
  Kind,
  State,
} from "./generated";
import { addressBytes, pda, rpc, type Deployment } from "./config";
import {
  accountFor,
  parseIntent,
  signerFor,
  type Intent,
  type Session,
} from "./session";
import {
  transact,
  ResultPending,
  RevertedTransaction,
  SimulationFailed,
  type Progress,
} from "./transactions";

const commitment = "confirmed" as const;
/** Activity records per activity account: `ACTIVITY_PAGE` in programs/paymvc/src/state.rs. */
export const ACTIVITY_PAGE = 32n;
/** Owners per directory account: `DIRECTORY_PAGE` in programs/paymvc/src/state.rs. */
export const DIRECTORY_PAGE = 32n;
const UPGRADEABLE_LOADER = address(
  "BPFLoaderUpgradeab1e11111111111111111111111",
);

// A transfer of lamports to a PDA leaves an empty system account, not application data.
function checked(
  account: MaybeEncodedAccount,
  owner: Address,
  size: number,
  discriminator?: ReadonlyUint8Array,
): MaybeEncodedAccount {
  if (!account.exists) return account;
  if (account.programAddress === SYSTEM_PROGRAM_ADDRESS && !account.data.length)
    return { address: account.address, exists: false };
  if (
    account.programAddress !== owner ||
    account.data.length !== size ||
    discriminator?.some((byte, i) => account.data[i] !== byte)
  )
    throw new Error(
      "Unexpected account owner or data. Check the deployment configuration.",
    );
  return account;
}
function profile(c: Deployment, account: MaybeEncodedAccount) {
  return decodeProfile(
    checked(
      account,
      c.program,
      getProfileSize(),
      getProfileDiscriminatorBytes(),
    ),
  );
}
async function readRaw(c: Deployment, key: Address, minContextSlot?: bigint) {
  const { context, value } = await rpc(c)
    .getAccountInfo(key, { encoding: "base64", commitment, minContextSlot })
    .send();
  if (minContextSlot !== undefined && context.slot < minContextSlot)
    throw new ResultPending();
  return { slot: context.slot, account: parseBase64RpcAccount(key, value) };
}
export async function readMint(c: Deployment, minContextSlot?: bigint) {
  const { account } = await readRaw(c, await pda(c, "mint"), minContextSlot);
  return decodeMint(checked(account, TOKEN_PROGRAM_ADDRESS, getMintSize()));
}

/** Deployments that passed verification in this page. The program cannot change. */
const verified = new Set<string>();

/**
 * Checks the network, that the program is immutable (no upgrade authority), and the demo
 * mint. A program with an upgrade authority could change under existing sessions.
 */
export async function verifyDeployment(c: Deployment, minContextSlot?: bigint) {
  const id = `${c.network}:${c.genesisHash}:${c.program}`;
  if (minContextSlot === undefined && verified.has(id)) return;
  const client = rpc(c);
  if ((await client.getGenesisHash().send()) !== c.genesisHash)
    throw new Error(
      "This RPC belongs to a different network. Check deployment configuration.",
    );
  const [program, mint] = await Promise.all([
    client.getAccountInfo(c.program, { encoding: "base64", commitment }).send(),
    readMint(c, minContextSlot),
  ]);
  const fail = () =>
    new Error(
      "Deployment verification failed. Check the program and demo mint.",
    );
  if (!program.value?.executable || program.value.owner !== UPGRADEABLE_LOADER)
    throw fail();
  // A loader-v3 program account holds `Program { programdata_address }`.
  const programBytes = getBase64Encoder().encode(program.value.data[0]);
  if (getU32Decoder().decode(programBytes) !== 2) throw fail();
  const programData = getAddressDecoder().decode(programBytes, 4);
  const data = await client
    // Only the header is needed, not the program bytes.
    .getAccountInfo(programData, {
      encoding: "base64",
      commitment,
      dataSlice: { offset: 0, length: 45 },
    })
    .send();
  // `ProgramData { slot, upgrade_authority_address: Option<Pubkey> }`: byte 12 is the option
  // tag. `solana program deploy --final` stores None. A local validator's "none" stores the
  // all-zero key, which nobody can sign for; only a local deployment may use it.
  const dataBytes = data.value
    ? getBase64Encoder().encode(data.value.data[0])
    : undefined;
  const frozen =
    dataBytes?.[12] === 0 ||
    (c.network === "localnet" &&
      dataBytes?.[12] === 1 &&
      dataBytes.slice(13, 45).every((byte) => !byte));
  if (
    !dataBytes ||
    data.value?.owner !== UPGRADEABLE_LOADER ||
    getU32Decoder().decode(dataBytes) !== 3 ||
    !frozen
  )
    throw fail();
  if (
    !mint.exists ||
    !mint.data.isInitialized ||
    mint.data.decimals !== 0 ||
    !isSome(mint.data.mintAuthority) ||
    mint.data.mintAuthority.value !== (await pda(c, "authority")) ||
    isSome(mint.data.freezeAuthority)
  )
    throw fail();
  verified.add(id);
}
export const profileAddress = (c: Deployment, owner: Address) =>
  pda(c, "profile", addressBytes.encode(owner));
export const entryAddress = (
  c: Deployment,
  owner: Address,
  operation: string,
) =>
  pda(
    c,
    "entry",
    addressBytes.encode(owner),
    getBase16Encoder().encode(operation),
  );
/** The activity account that holds record `index` of `owner`. */
export const activityAddress = (c: Deployment, owner: Address, index: bigint) =>
  pda(
    c,
    "activity",
    addressBytes.encode(owner),
    getU64Encoder().encode(index / ACTIVITY_PAGE),
  );
/** The directory account that holds directory index `index`. */
export const membersAddress = (c: Deployment, index: bigint) =>
  pda(c, "members", getU64Encoder().encode(index / DIRECTORY_PAGE));

/**
 * Reads `addresses` in one `getMultipleAccounts` call: one snapshot at one slot.
 * Reads that depend on these accounts pass the slot as `minContextSlot`, so a
 * lagging node refuses them instead of answering from older state.
 */
async function snapshot(
  c: Deployment,
  addresses: Address[],
  minContextSlot?: bigint,
) {
  const { context, value } = await rpc(c)
    .getMultipleAccounts(addresses, {
      encoding: "base64",
      commitment,
      minContextSlot,
    })
    .send();
  if (minContextSlot !== undefined && context.slot < minContextSlot)
    throw new ResultPending();
  return {
    slot: context.slot,
    accounts: value.map((account, i) =>
      parseBase64RpcAccount(addresses[i]!, account),
    ),
  };
}
export async function tokenAddress(c: Deployment, owner: Address) {
  return (
    await findAssociatedTokenPda({
      owner,
      mint: await pda(c, "mint"),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    })
  )[0];
}
function verifyOwner(c: Deployment, account: { programAddress: Address }) {
  if (account.programAddress !== c.program)
    throw new Error(
      "Unexpected account owner. Check the deployment configuration.",
    );
}
export class FundingRequired extends Error {
  constructor(
    public address: Address,
    public required: bigint,
  ) {
    super(
      "Fund the saved wallet address with devnet SOL, then retry Start demo.",
    );
  }
}
export async function fundingBudget(c: Deployment, visitor: Address) {
  const client = rpc(c);
  const rent = (size: number) =>
    client.getMinimumBalanceForRentExemption(BigInt(size)).send();
  const [profile, token, members, entry, activity] = await Promise.all([
    rent(getProfileSize()),
    rent(getTokenSize()),
    rent(getMembersSize()),
    rent(getEntrySize()),
    rent(getActivitySize()),
  ]);
  // Registration (which may open a directory page), then eight payments: one entry each,
  // and the first activity account of this wallet and of one contact. Plus fees.
  const estimate =
    profile + token + members + 8n * entry + 2n * activity + 5_000_000n;
  const required = estimate > 50_000_000n ? estimate : 50_000_000n;
  const { context, value: balance } = await client
    .getBalance(visitor, { commitment })
    .send();
  return { balance, required, slot: context.slot };
}

/**
 * The credits in an owner's associated token account, the account that the app
 * spends from. A wallet can close an empty one, so a missing account holds 0.
 */
async function credits(c: Deployment, owner: Address, minContextSlot?: bigint) {
  const {
    slot,
    accounts: [account],
  } = await snapshot(c, [await tokenAddress(c, owner)], minContextSlot);
  return { slot, balance: await tokenBalance(c, owner, account!) };
}
/** The verified balance of `owner`'s associated token account, read as `account`. */
async function tokenBalance(
  c: Deployment,
  owner: Address,
  account: Parameters<typeof decodeToken>[0],
) {
  const token = decodeToken(
    checked(account, TOKEN_PROGRAM_ADDRESS, getTokenSize()),
  );
  if (!token.exists) return 0n;
  if (
    token.data.state !== AccountState.Initialized ||
    token.data.owner !== owner ||
    token.data.mint !== (await pda(c, "mint"))
  )
    throw new Error("Token account verification failed.");
  return token.data.amount;
}

/** A read that the RPC could not answer at the needed slot yet. */
const pending = (): never => {
  throw new ResultPending();
};

/**
 * A new attempt can follow an earlier one that a lagging RPC did not show. It then
 * fails, in simulation or on chain, because the earlier attempt already made the change. Reads state from
 * the failure's slot on and returns true when `done` finds the expected effect there.
 *
 * When that read fails, the confirmed failure stands. It is not reported as pending,
 * because an automatic recheck would sign a new transaction. The user's explicit
 * retry reads the state again before it signs.
 */
export async function landedEarlier<T>(
  error: unknown,
  read: (minContextSlot: bigint) => Promise<T>,
  done: (state: T) => boolean,
) {
  // A landed failure, or a simulation that read the state before signing.
  if (
    !(
      error instanceof RevertedTransaction || error instanceof SimulationFailed
    ) ||
    !error.slot
  )
    return false;
  let state: T;
  try {
    state = await read(error.slot);
  } catch {
    return false;
  }
  return done(state);
}

export function payments(
  c: Deployment,
  s: Session,
  persist: () => void,
  progress: Progress,
) {
  const client = rpc(c);
  const program = { programAddress: c.program };
  /** The newest slot that a transaction's instructions were built from. */
  let readSlot: bigint | undefined;
  const track = (slot: bigint) => {
    if (readSlot === undefined || slot > readSlot) readSlot = slot;
  };
  /** Fails before signing when the wallet cannot pay the fee and the new accounts' rent. */
  async function requireLamports(owner: Address, sizes: number[]) {
    // A system account must end a transaction empty or rent-exempt, so the payer also
    // keeps the minimum for a zero-byte account.
    const [{ context, value: balance }, ...rents] = await Promise.all([
      client.getBalance(owner, { commitment, minContextSlot: readSlot }).send(),
      ...[0, ...sizes].map((size) =>
        client.getMinimumBalanceForRentExemption(BigInt(size)).send(),
      ),
    ]);
    track(context.slot);
    const fee = 10_000n;
    if (balance < rents.reduce((sum, rent) => sum + rent, fee))
      throw new Error(
        "This wallet needs more devnet SOL for fees and account rent. Fund its address, then retry.",
      );
  }
  /** Creates `owner`'s credit account if it was closed, so that it can receive credits. */
  async function tokenAccountFor(payer: TransactionSigner, owner: Address) {
    const ata = await tokenAddress(c, owner);
    const { slot, account } = await readRaw(c, ata, readSlot);
    track(slot);
    const token = checked(account, TOKEN_PROGRAM_ADDRESS, getTokenSize());
    if (token.exists) await tokenBalance(c, owner, token);
    const instructions: Instruction[] = [
      getCreateAssociatedTokenIdempotentInstruction({
        payer,
        ata,
        owner,
        mint: await pda(c, "mint"),
      }),
    ];
    return { instructions, size: token.exists ? 0 : getTokenSize() };
  }

  async function readEntry(id: Address, minContextSlot?: bigint) {
    const { account, slot } = await readRaw(c, id, minContextSlot);
    track(slot);
    return decodeEntry(
      checked(account, c.program, getEntrySize(), getEntryDiscriminatorBytes()),
    );
  }
  async function execute(intent: Intent) {
    await apply(intent);
    s.stateSlot = readSlot?.toString();
  }
  async function apply(intent: Intent) {
    readSlot = s.stateSlot ? BigInt(s.stateSlot) : undefined;
    const { amount } = parseIntent(intent);
    await verifyDeployment(c);
    const actor = accountFor(s).address;
    const signer = await signerFor(s);
    if (intent.action === "send" || intent.action === "request") {
      const recipient = address(intent.recipient);
      if (actor === recipient)
        throw new Error("Choose someone other than yourself.");
      const id = await entryAddress(c, actor, intent.operation);
      const kind = intent.action === "send" ? Kind.Transfer : Kind.Request;
      const verify = (account: Account<Entry>) => {
        if (
          account.data.from !== actor ||
          account.data.to !== recipient ||
          account.data.amount !== amount ||
          account.data.kind !== kind
        )
          throw new Error(
            "The saved operation does not match its on-chain record.",
          );
      };
      const read = (minContextSlot?: bigint) => readEntry(id, minContextSlot);
      const previous = await read(readSlot);
      if (previous.exists) {
        verify(previous);
        return;
      }
      let slot: bigint;
      try {
        slot = await transact(
          c,
          s,
          persist,
          progress,
          intent.operation,
          async () => {
            const {
              slot: profileSlot,
              accounts: [fromAccount, toAccount],
            } = await snapshot(
              c,
              [
                await profileAddress(c, actor),
                await profileAddress(c, recipient),
              ],
              readSlot,
            );
            track(profileSlot);
            const fromProfile = profile(c, fromAccount!);
            const toProfile = profile(c, toAccount!);
            if (!fromProfile.exists)
              throw new Error("This wallet is not registered.");
            if (!toProfile.exists)
              throw new Error("Choose a registered PayMVC account.");

            const counts = [
              fromProfile.data.activityCount,
              toProfile.data.activityCount,
            ];
            // An activity account is created with the first record of each page.
            const sizes = [
              getEntrySize(),
              ...counts
                .filter((count) => count % ACTIVITY_PAGE === 0n)
                .map(() => getActivitySize()),
            ];
            const fromActivity = await activityAddress(c, actor, counts[0]!);
            const toActivity = await activityAddress(c, recipient, counts[1]!);
            const operation = getBase16Encoder().encode(intent.operation);
            if (kind === Kind.Request) {
              await requireLamports(actor, sizes);
              return [
                await getRequestInstructionAsync(
                  {
                    from: signer,
                    fromActivity,
                    payerActivity: toActivity,
                    payer: recipient,
                    amount,
                    operation,
                  },
                  program,
                ),
              ];
            }
            const held = await credits(c, actor, readSlot);
            track(held.slot);
            if (held.balance < amount)
              throw new Error(
                "Not enough demo credits. No payment was completed.",
              );
            const receiver = await tokenAccountFor(signer, recipient);
            await requireLamports(actor, [
              ...sizes,
              ...(receiver.size ? [receiver.size] : []),
            ]);
            return [
              ...receiver.instructions,
              await getSendInstructionAsync(
                {
                  from: signer,
                  fromActivity,
                  toActivity,
                  fromCredits: await tokenAddress(c, actor),
                  toCredits: await tokenAddress(c, recipient),
                  to: recipient,
                  amount,
                  operation,
                },
                program,
              ),
            ];
          },
          () => readSlot,
          async (slot) => {
            const landed = await read(slot);
            if (!landed.exists) return "absent";
            verify(landed);
            return "present";
          },
        );
      } catch (error) {
        const earlier = await landedEarlier(error, read, (landed) => {
          if (!landed.exists) return false;
          verify(landed);
          return true;
        });
        if (!earlier) throw error;
        return;
      }
      // A node behind the confirmation slot refuses the read. Recheck it later.
      const result = await read(slot).catch(pending);
      if (!result.exists) throw new ResultPending();
      verify(result);
    } else {
      const id = address(intent.id);
      const read = async (minContextSlot?: bigint) => {
        const entry = await readEntry(id, minContextSlot);
        if (!entry.exists) throw new ResultPending();
        if (
          entry.data.from !== intent.recipient ||
          entry.data.amount !== amount
        )
          throw new Error(
            "The saved operation does not match its on-chain record.",
          );
        if (entry.data.to !== actor || entry.data.kind !== Kind.Request)
          throw new Error("Only the intended payer can resolve a request.");
        return entry;
      };
      const entry = await read(readSlot);
      const approve = intent.action === "approve";
      const expected = approve ? State.Paid : State.Declined;
      if (entry.data.state === expected) return;
      if (entry.data.state !== State.Pending) {
        // A terminal opposite resolution makes this operation impossible.
        delete s.journal[intent.operation];
        if (s.intent?.operation === intent.operation) s.intent = null;
        persist();
        throw new Error(
          approve
            ? "This request was declined. No payment was made."
            : "This request was paid and cannot be declined.",
        );
      }
      let slot: bigint;
      try {
        slot = await transact(
          c,
          s,
          persist,
          progress,
          intent.operation,
          async () => {
            // The entry address is derived from (from, operation). Decline needs no token accounts.
            const input = {
              payer: signer,
              from: entry.data.from,
              operation: entry.data.operation,
            };
            if (!approve) {
              await requireLamports(actor, []);
              return [await getDeclineInstructionAsync(input, program)];
            }
            const held = await credits(c, actor, readSlot);
            track(held.slot);
            if (held.balance < entry.data.amount)
              throw new Error(
                "Not enough demo credits. No payment was completed.",
              );
            const receiver = await tokenAccountFor(signer, entry.data.from);
            await requireLamports(actor, receiver.size ? [receiver.size] : []);
            return [
              ...receiver.instructions,
              await getApproveInstructionAsync(
                {
                  ...input,
                  payerCredits: await tokenAddress(c, actor),
                  fromCredits: await tokenAddress(c, entry.data.from),
                },
                program,
              ),
            ];
          },
          () => readSlot,
          async (slot) => {
            const { data } = await read(slot);
            if (data.state === State.Pending) return "absent";
            return data.state === expected ? "present" : "conflict";
          },
        );
      } catch (error) {
        // As for a payment: an earlier attempt may have resolved the request already.
        const earlier = await landedEarlier(
          error,
          read,
          (entry) => entry.data.state === expected,
        );
        if (!earlier) throw error;
        return;
      }
      const resolved = await read(slot).catch(pending);
      if (resolved.data.state !== expected) throw new ResultPending();
    }
  }

  async function setup() {
    readSlot = s.stateSlot ? BigInt(s.stateSlot) : undefined;
    progress("Checking deployment and testnet funding");
    await verifyDeployment(c);
    const visitor = accountFor(s).address;
    const budget = await fundingBudget(c, visitor);
    if (!Object.keys(s.journal).length && budget.balance < budget.required)
      throw new FundingRequired(visitor, budget.required);
    const owner = await signerFor(s);
    track(budget.slot);
    const key = await profileAddress(c, visitor);
    const registered = async (minContextSlot?: bigint) => {
      const { slot, account } = await readRaw(c, key, minContextSlot);
      track(slot);
      const saved = profile(c, account);
      if (!saved.exists) return false;
      if (saved.data.owner !== visitor)
        throw new Error("The registered wallet does not match this session.");
      return true;
    };
    if (!(await registered(readSlot))) {
      const slot = await transact(
        c,
        s,
        persist,
        (status) => progress(`Registering your wallet — ${status}`),
        "register",
        async () => {
          const {
            slot: directorySlot,
            accounts: [account],
          } = await snapshot(c, [await pda(c, "directory")], readSlot);
          track(directorySlot);
          const directory = decodeDirectory(account!);
          if (!directory.exists)
            throw new Error("The PayMVC directory was not found.");
          verifyOwner(c, directory);
          // The program mints into the owner's credit account, so the same transaction
          // creates it first when it is missing.
          const credits = await tokenAccountFor(owner, owner.address);
          // The page that holds the next index. Registrations that read the same
          // count land in the same page, so only a page boundary makes one stale.
          return [
            ...credits.instructions,
            await getRegisterInstructionAsync(
              {
                owner,
                members: await membersAddress(c, directory.data.count),
                mint: await pda(c, "mint"),
                authority: await pda(c, "authority"),
                credits: await tokenAddress(c, owner.address),
              },
              program,
            ),
          ];
        },
        () => readSlot,
        async (slot) => ((await registered(slot)) ? "present" : "absent"),
      );
      if (!(await registered(slot).catch(pending))) throw new ResultPending();
    }
    s.stateSlot = readSlot?.toString();
    s.ready = true;
    persist();
    progress("");
  }
  return { setup, execute };
}

export async function readContacts(c: Deployment, s: Session, offset: bigint) {
  const {
    slot,
    accounts: [account],
  } = await snapshot(c, [await pda(c, "directory")]);
  const directory = decodeDirectory(account!);
  if (!directory.exists) throw new Error("The PayMVC directory was not found.");
  verifyOwner(c, directory);
  const { count } = directory.data;
  const remaining = count > offset ? count - offset : 0n;
  const size = remaining > 6n ? 6n : remaining;
  const indexes = Array.from(
    { length: Number(size) },
    (_, i) => offset + BigInt(i),
  );
  // Six consecutive indexes span at most two pages. A registration writes its page in
  // the same transaction as the count, so a read at or after the count's slot finds it.
  const pages = [...new Set(indexes.map((index) => index / DIRECTORY_PAGE))];
  if (!pages.length) return { addresses: [], next: undefined };
  const { accounts } = await snapshot(
    c,
    await Promise.all(
      pages.map((page) => membersAddress(c, page * DIRECTORY_PAGE)),
    ),
    slot,
  );
  const byPage = new Map(
    pages.map((page, i) => {
      const members = decodeMembers(accounts[i]!);
      if (!members.exists) throw new ResultPending();
      verifyOwner(c, members);
      return [page, members.data.owners];
    }),
  );
  const addresses: Address[] = [];
  const self = accountFor(s).address;
  let next = offset;
  for (const index of indexes) {
    const owner = byPage.get(index / DIRECTORY_PAGE)![
      Number(index % DIRECTORY_PAGE)
    ]!;
    if (owner !== self) {
      if (addresses.length === 5) break;
      addresses.push(owner);
    }
    next++;
  }
  return { addresses, next: next < count ? next : undefined };
}

/**
 * The verified credit balance and activity count of a registered owner, read
 * together at one slot. Later reads pass `slot` as their minimum.
 */
export async function readAccount(c: Deployment, owner: Address) {
  const {
    slot,
    accounts: [profileAccount, tokenAccount],
  } = await snapshot(c, [
    await profileAddress(c, owner),
    await tokenAddress(c, owner),
  ]);
  const registered = profile(c, profileAccount!);
  if (!registered.exists) throw new Error("This wallet is not registered.");

  return {
    slot,
    balance: await tokenBalance(c, owner, tokenAccount!),
    count: registered.data.activityCount,
  };
}

export async function readDashboard(
  c: Deployment,
  s: Session,
  limit = 50,
  cursor?: bigint,
) {
  const visitor = accountFor(s).address;
  const { slot, balance, count } = await readAccount(c, visitor);
  if (slot < BigInt(s.stateSlot ?? "0"))
    throw new Error(
      "The node is behind the confirmed request. Refresh to try again.",
    );
  // Read pages with an absolute cursor: each page holds the records with index < `before`.
  // A record that lands between reads gets a new, higher index, so it never shifts a later page.
  const entries: Awaited<ReturnType<typeof readActivity>> = [];
  let before = cursor ?? count;
  while (before > 0n && entries.length < limit) {
    const page = await readActivity(
      c,
      visitor,
      before,
      Math.min(50, limit - entries.length),
      slot,
    );
    entries.push(...page);
    before -= BigInt(page.length);
  }
  return {
    balance,
    count,
    canReorganize: true,
    entries: entries.map((a) => {
      verifyOwner(c, a);
      if (a.data.from !== visitor && a.data.to !== visitor)
        throw new Error("Activity participant verification failed.");
      return {
        id: a.address,
        from: a.data.from,
        to: a.data.to,
        amount: a.data.amount,
        kind: a.data.kind,
        state: a.data.state,
      };
    }),
  };
}

/** The entries of `owner` with activity index < `before`, newest first. At most 50 per read. */
export async function readActivity(
  c: Deployment,
  owner: Address,
  before: bigint,
  limit: number,
  minContextSlot?: bigint,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error("Read from 1 to 50 activity records at a time.");
  const client = rpc(c);
  const size = before < BigInt(limit) ? Number(before) : limit;
  if (!size) return [];
  const indexes = Array.from(
    { length: size },
    (_, i) => before - 1n - BigInt(i),
  );
  // Consecutive records share an activity account, so read each account once.
  const pages = [...new Set(indexes.map((index) => index / ACTIVITY_PAGE))];
  const accounts = await fetchAllActivity(
    client,
    await Promise.all(
      pages.map((page) => activityAddress(c, owner, page * ACTIVITY_PAGE)),
    ),
    { commitment, minContextSlot },
  );
  accounts.forEach((account) => verifyOwner(c, account));
  const byPage = new Map(pages.map((page, i) => [page, accounts[i]!]));
  return fetchAllEntry(
    client,
    indexes.map(
      (index) =>
        byPage.get(index / ACTIVITY_PAGE)!.data.entries[
          Number(index % ACTIVITY_PAGE)
        ]!,
    ),
    { commitment, minContextSlot },
  );
}
