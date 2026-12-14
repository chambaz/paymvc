import { beforeEach, expect, it, vi } from "vitest";
import {
  address,
  getBase64Decoder,
  type ReadonlyUint8Array,
  type Address,
} from "@solana/kit";
import {
  TOKEN_PROGRAM_ADDRESS,
  AccountState,
  getTokenEncoder,
} from "@solana-program/token";
import {
  getProfileEncoder,
  getMembersEncoder,
  getDirectoryEncoder,
} from "../../src/chain/generated";
import { parseDeployment, pda } from "../../src/chain/config";
import { accountFor, newSession } from "../../src/chain/session";

// The app spends from the owner's associated token account. A wallet can close an
// empty one; the account then reads as 0 credits instead of failing the dashboard.
// The profile and the token account are one snapshot, and later reads wait for its slot.

const config = parseDeployment({
  network: "localnet",
  rpcUrl: "http://127.0.0.1:8899",
  program: "2LqK3mU8MZ1Hc3nBHqwhpFvH44bqbJJ9YQyEJLH6mywa",
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  faucetUrl: "https://faucet.solana.com",
});
const owner = address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin");
const SLOT = 77n;
const mocks = vi.hoisted(() => ({
  multiple: vi.fn(),
  activity: vi.fn(),
  entries: vi.fn(),
}));
vi.mock("../../src/chain/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/chain/config")>()),
  rpc: () => ({
    getMultipleAccounts: (...args: unknown[]) => ({
      send: () => mocks.multiple(...args),
    }),
  }),
}));
vi.mock("../../src/chain/generated", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/chain/generated")>()),
  fetchAllActivity: mocks.activity,
  fetchAllEntry: mocks.entries,
}));
const { readAccount, readDashboard, readContacts } =
  await import("../../src/chain/payments");

const raw = (data: ReadonlyUint8Array, program = config.program) => ({
  owner: program,
  data: [getBase64Decoder().decode(data), "base64"],
});
const profile = raw(
  getProfileEncoder().encode({ owner, activityCount: 3n, bump: 1 }),
);
const balance = (mint: Address) =>
  raw(
    getTokenEncoder().encode({
      mint,
      owner,
      amount: 42n,
      state: AccountState.Initialized,
      delegate: null,
      isNative: null,
      delegatedAmount: 0n,
      closeAuthority: null,
    }),
    TOKEN_PROGRAM_ADDRESS,
  );
const snapshot = (token: unknown) =>
  mocks.multiple.mockResolvedValue({
    context: { slot: SLOT },
    value: [profile, token],
  });
beforeEach(() => {
  vi.resetAllMocks();
  snapshot(null);
});
it("does not decode lamports at a prefunded token address as credits", async () => {
  snapshot({ owner: "11111111111111111111111111111111", data: ["", "base64"] });
  expect((await readAccount(config, owner)).balance).toBe(0n);
});
it("reads the profile and the token account in one call at one slot", async () => {
  expect(await readAccount(config, owner)).toEqual({
    slot: SLOT,
    balance: 0n,
    count: 3n,
  });
  expect(mocks.multiple).toHaveBeenCalledOnce();
  expect(mocks.multiple.mock.calls[0]![0]).toHaveLength(2);
});

it("reads the credits of an open token account", async () => {
  snapshot(balance(await pda(config, "mint")));
  expect((await readAccount(config, owner)).balance).toBe(42n);
});

it("rejects a token account for another mint", async () => {
  snapshot(balance(owner));
  await expect(readAccount(config, owner)).rejects.toThrow(
    "Token account verification failed.",
  );
});

it("reads activity no older than the account snapshot", async () => {
  const entry = address("11111111111111111111111111111111");
  mocks.activity.mockResolvedValue([
    {
      programAddress: config.program,
      data: { entries: Array(32).fill(entry) },
    },
  ]);
  // The profile counts three records, so the entry read returns three.
  const s = await newSession(config);
  mocks.entries.mockResolvedValue(
    Array(3).fill({
      address: entry,
      programAddress: config.program,
      data: {
        from: accountFor(s).address,
        to: entry,
        amount: 1n,
        kind: 0,
        state: 1,
      },
    }),
  );
  await readDashboard(config, s);
  for (const read of [mocks.activity, mocks.entries])
    expect(read.mock.calls[0]![2]).toMatchObject({ minContextSlot: SLOT });
});

it.each([5, 10])(
  "consumes self after %i other owners without skipping a new registration",
  async (n) => {
    const session = await newSession(config);
    const peers = await Promise.all(
      Array.from(
        { length: n },
        async () => accountFor(await newSession(config)).address,
      ),
    );
    const owners = [
      ...peers,
      accountFor(session).address,
      ...Array(31 - n).fill(owner),
    ];
    const reply = (data: ReadonlyUint8Array) => ({
      context: { slot: SLOT },
      value: [raw(data)],
    });
    const directory = (count: number) => {
      mocks.multiple
        .mockResolvedValueOnce(
          reply(getDirectoryEncoder().encode({ count, bump: 1 })),
        )
        .mockResolvedValueOnce(reply(getMembersEncoder().encode({ owners })));
    };
    const offset = BigInt(n - 5);
    directory(n + 1);
    expect(await readContacts(config, session, offset)).toEqual({
      addresses: peers.slice(-5),
      next: undefined,
    });
    directory(n + 2);
    const page = await readContacts(config, session, offset);
    expect(page.next).toBe(BigInt(n + 1));
    directory(n + 2);
    expect((await readContacts(config, session, page.next!)).addresses).toEqual(
      [owner],
    );
  },
);
