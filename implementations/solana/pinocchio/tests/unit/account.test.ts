import { beforeEach, expect, it, vi } from "vitest";
import { address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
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
  token: vi.fn(),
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
vi.mock("@solana-program/token", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@solana-program/token")>()),
  decodeToken: mocks.token,
}));
vi.mock("../../src/chain/generated", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/chain/generated")>()),
  decodeProfile: () => ({
    exists: true,
    programAddress: config.program,
    data: { activityCount: 3n },
  }),
  fetchAllActivity: mocks.activity,
  fetchAllEntry: mocks.entries,
}));
const { readAccount, readDashboard } = await import("../../src/chain/payments");

beforeEach(() => {
  vi.resetAllMocks();
  mocks.multiple.mockResolvedValue({
    context: { slot: SLOT },
    value: [null, null],
  });
});

it("reads the profile and the token account in one call at one slot", async () => {
  mocks.token.mockReturnValue({ exists: false });
  expect(await readAccount(config, owner)).toEqual({
    slot: SLOT,
    balance: 0n,
    count: 3n,
  });
  expect(mocks.multiple).toHaveBeenCalledOnce();
  expect(mocks.multiple.mock.calls[0]![0]).toHaveLength(2);
});

it("reads the credits of an open token account", async () => {
  mocks.token.mockReturnValue({
    exists: true,
    programAddress: TOKEN_PROGRAM_ADDRESS,
    data: { owner, mint: await pda(config, "mint"), amount: 42n },
  });
  expect((await readAccount(config, owner)).balance).toBe(42n);
});

it("rejects a token account for another mint", async () => {
  mocks.token.mockReturnValue({
    exists: true,
    programAddress: TOKEN_PROGRAM_ADDRESS,
    data: { owner, mint: owner, amount: 42n },
  });
  await expect(readAccount(config, owner)).rejects.toThrow(
    "Token account verification failed.",
  );
});

it("reads activity no older than the account snapshot", async () => {
  mocks.token.mockReturnValue({ exists: false });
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
