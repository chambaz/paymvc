import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Address,
  Keypair,
  nativeToScVal,
  StrKey,
  xdr,
} from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { parseDeployment } from "../../src/chain/config";
import { simulationError } from "../../src/chain/errors";
import {
  accountFor,
  newSession,
  operationId,
  type Session,
} from "../../src/chain/session";
import { inclusionFee } from "../../src/chain/transactions";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  transact: vi.fn(),
  /** Replaces the ledger read for a test. */
  ledger: undefined as undefined | (() => Promise<unknown>),
}));
// A network that passes deployment verification: both instances run the expected WASM.
vi.mock("../../src/chain/config", async (original) => {
  const actual = await original<typeof import("../../src/chain/config")>();
  return {
    ...actual,
    server: (config: { passphrase: string; contract: string }) => ({
      getNetwork: async () => ({ passphrase: config.passphrase }),
      getLedgerEntries: async (...keys: { toXDR: (f: string) => string }[]) =>
        mocks.ledger?.() ?? {
          entries: keys.map((key) => ({
            key,
            val: {
              type: "contractData",
              contractData: {
                val: {
                  type: "scvContractInstance",
                  instance: {
                    executable: {
                      type: "contractExecutableWasm",
                      wasmHash: { toString: () => "0".repeat(64) },
                    },
                  },
                },
              },
            },
          })),
        },
    }),
  };
});
vi.mock("../../src/chain/transactions", async (original) => ({
  ...(await original<typeof import("../../src/chain/transactions")>()),
  readContract: mocks.read,
  transact: mocks.transact,
}));
const { fundingBudget, payments, readContacts, verifyDeployment } =
  await import("../../src/chain/payments");

const c = parseDeployment({
  network: "localnet",
  passphrase: "Standalone Network ; February 2017",
  rpcUrl: "http://127.0.0.1:8000/rpc",
  horizonUrl: "http://127.0.0.1:8000",
  faucetUrl: "http://127.0.0.1:8000/friendbot",
  contract: "CC23TODW7GXLDPJIPI3LVLAUVRQHXKW222GEEBPNJOLXTUGWOOHLHIY5",
  token: "CC23TODW7GXLDPJIPI3LVLAUVRQHXKW222GEEBPNJOLXTUGWOOHLHIY5",
  codeHash: "0".repeat(64),
  tokenHash: "0".repeat(64),
});
const peer = Keypair.random().publicKey();
let session: Session;
const operation = operationId();
const scEntry = (from: string, to: string, kind = "Transfer", state = "Paid") =>
  xdr.ScVal.scvMap(
    [
      ["amount", nativeToScVal(7n, { type: "i128" })],
      ["from", new Address(from).toScVal()],
      ["kind", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(kind)])],
      [
        "operation",
        nativeToScVal(Buffer.from(operation, "hex"), { type: "bytes" }),
      ],
      ["state", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(state)])],
      ["to", new Address(to).toScVal()],
    ].map(
      ([key, val]) =>
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(key as string),
          val: val as xdr.ScVal,
        }),
    ),
  );
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.ledger = undefined;
  session = await newSession(c);
});

it("names contract errors from a failed simulation", () => {
  expect(simulationError("HostError: Error(Contract, #2)")).toBe(
    "Choose a different, registered PayMVC account.",
  );
  expect(simulationError("HostError: Error(Contract, #101)")).toBe(
    "Not enough demo credits. No payment was completed.",
  );
  expect(simulationError("HostError: Error(Budget, ExceededLimit)")).toMatch(
    /could not prepare this step/,
  );
});

it("pays at least the minimum fee and at most 0.01 XLM", () => {
  expect(inclusionFee("100")).toBe("10000");
  expect(inclusionFee("25000")).toBe("25000");
  expect(inclusionFee("9999999")).toBe("100000");
  expect(inclusionFee("not a number")).toBe("10000");
});

it("confirms only a matching saved payment when RPC history no longer has it", async () => {
  const owner = accountFor(session).address;
  session.journal[operation] = {
    raw: "saved",
    hash: "1".repeat(64),
    preparedLedger: 10,
    confirmed: false,
  };
  const persist = vi.fn();
  mocks.read.mockImplementation(async (_c, _source, contract, method) => {
    if (method === "entry") return scEntry(owner, peer);
    if (method === "token") return new Address(c.token).toScVal();
    if (method === "decimals") return nativeToScVal(0, { type: "u32" });
    throw new Error(`Unexpected read ${contract} ${method}`);
  });
  const app = payments(c, session, persist, () => {});
  const intent = {
    action: "send" as const,
    recipient: peer,
    amount: "7",
    id: "",
    operation,
  };
  await expect(app.execute({ ...intent, amount: "8" })).rejects.toThrow(
    "does not match",
  );
  expect(session.journal[operation]!.confirmed).toBe(false);
  expect(persist).not.toHaveBeenCalled();
  await app.execute(intent);
  // The entry proves the effect, so nothing is rebroadcast or signed again.
  expect(mocks.transact).not.toHaveBeenCalled();
  expect(session.journal[operation]!.confirmed).toBe(true);
  expect(persist).toHaveBeenCalled();
});

it.each([
  ["approve", "Declined"],
  ["decline", "Paid"],
] as const)(
  "releases a saved %s when the opposite response won",
  async (action, state) => {
    const owner = accountFor(session).address;
    const label = operationId();
    session.journal[label] = {
      raw: "saved",
      hash: "1".repeat(64),
      preparedLedger: 10,
      confirmed: false,
    };
    session.intent = {
      action,
      recipient: peer,
      amount: "7",
      id: `${peer}:${operation}`,
      operation: label,
    };
    mocks.read.mockImplementation(async (_c, _source, _contract, method) => {
      if (method === "token") return new Address(c.token).toScVal();
      if (method === "decimals") return nativeToScVal(0, { type: "u32" });
      return scEntry(peer, owner, "Request", state);
    });
    const persist = vi.fn();
    await expect(
      payments(c, session, persist, () => {}).execute(session.intent),
    ).rejects.toThrow(`already ${state}`);
    expect(session.intent).toBeNull();
    expect(session.journal[label]).toBeUndefined();
    expect(persist).toHaveBeenCalled();
    expect(mocks.transact).not.toHaveBeenCalled();
  },
);

it.each([5, 10])(
  "consumes self after %i contacts without skipping a concurrent registration",
  async (size) => {
    const others = Array.from({ length: size }, () =>
      Keypair.random().publicKey(),
    );
    const members = [...others, accountFor(session).address];
    const newcomer = Keypair.random().publicKey();
    let append = false;
    mocks.read.mockImplementation(
      async (_c, _source, _contract, method, args) => {
        if (method === "profile_count")
          return nativeToScVal(BigInt(members.length), { type: "u64" });
        const start = Number(args[0].value);
        const page = members.slice(start, start + args[1].value);
        if (append) {
          members.push(newcomer);
          append = false;
        }
        return xdr.ScVal.scvVec(page.map((a) => new Address(a).toScVal()));
      },
    );
    const start = size === 5 ? 0n : (await readContacts(c, session, 0n)).next!;
    expect(start).toBe(BigInt(size - 5));
    expect(await readContacts(c, session, start)).toEqual({
      addresses: others.slice(-5),
      next: undefined,
    });
    append = true;
    const page = await readContacts(c, session, start);
    expect(page.next).toBe(BigInt(size + 1));
    expect(await readContacts(c, session, page.next!)).toEqual({
      addresses: [newcomer],
      next: undefined,
    });
  },
);

it("offers more contacts when a full page arrives after a stale count", async () => {
  const addresses = Array.from({ length: 6 }, () =>
    new Address(Keypair.random().publicKey()).toScVal(),
  );
  mocks.read.mockImplementation(async (_c, _source, _contract, method) =>
    method === "profile_count"
      ? nativeToScVal(5n, { type: "u64" })
      : xdr.ScVal.scvVec(addresses),
  );
  const page = await readContacts(c, session, 0n);
  expect(page.addresses).toHaveLength(5);
  expect(page.next).toBe(5n);
});

it("ends the list when a full page reaches the count", async () => {
  // The page includes the owner, so it yields five contacts and reaches the count of 6.
  const addresses = [
    new Address(accountFor(session).address).toScVal(),
    ...Array.from({ length: 5 }, () =>
      new Address(Keypair.random().publicKey()).toScVal(),
    ),
  ];
  let count = 6n;
  mocks.read.mockImplementation(async (_c, _source, _contract, method) =>
    method === "profile_count"
      ? nativeToScVal(count, { type: "u64" })
      : xdr.ScVal.scvVec(addresses),
  );
  expect((await readContacts(c, session, 0n)).next).toBeUndefined();
  // A registration between the reads leaves more to load.
  mocks.read.mockImplementation(async (_c, _source, _contract, method) =>
    method === "profile_count"
      ? nativeToScVal(count++, { type: "u64" })
      : xdr.ScVal.scvVec(addresses),
  );
  expect((await readContacts(c, session, 0n)).next).toBe(6n);
});

it("reads an account that does not exist yet as unfunded", async () => {
  mocks.ledger = async () => ({ entries: [] });
  const owner = Keypair.random().publicKey();
  await expect(fundingBudget(c, owner)).resolves.toMatchObject({ balance: 0n });
  mocks.ledger = async () => ({
    entries: [{ val: { type: "account", account: { balance: 70_000_000n } } }],
  });
  await expect(fundingBudget(c, owner)).resolves.toMatchObject({
    balance: 70_000_000n,
  });
});

it("reports a failed funding read instead of an unfunded account", async () => {
  mocks.ledger = async () => {
    throw new Error("503 Service Unavailable");
  };
  await expect(fundingBudget(c, Keypair.random().publicKey())).rejects.toThrow(
    "Could not check XLM funding",
  );
});

describe("deployment verification", () => {
  /** A deployment with its own contract ID, so no earlier check is cached. */
  const fresh = () =>
    parseDeployment({
      ...c,
      contract: StrKey.encodeContract(
        Buffer.from(Keypair.random().rawPublicKey()),
      ),
    });
  /** The token address and the decimals that the contracts report. */
  const reads = (token: string, decimals: number) =>
    mocks.read.mockImplementation(
      async (_c: unknown, _source: unknown, _id: unknown, method: string) =>
        method === "token"
          ? new Address(token).toScVal()
          : nativeToScVal(decimals, { type: "u32" }),
    );

  it("accepts the expected code, token, and decimals", async () => {
    const d = fresh();
    reads(d.token, 0);
    await expect(verifyDeployment(d)).resolves.toBeUndefined();
    await expect(
      verifyDeployment({ ...d, tokenHash: "1".repeat(64) }),
    ).rejects.toThrow("Deployment verification failed");
  });
  it("rejects other contract code", async () => {
    const d = fresh();
    reads(d.token, 0);
    mocks.ledger = async () => ({ entries: [] });
    await expect(verifyDeployment(d)).rejects.toThrow(
      "Deployment verification failed",
    );
  });
  it("rejects another token or token decimals", async () => {
    const d = fresh();
    reads(StrKey.encodeContract(Buffer.alloc(32, 7)), 0);
    await expect(verifyDeployment(d)).rejects.toThrow("token configuration");
    reads(d.token, 7);
    await expect(verifyDeployment(d)).rejects.toThrow("token configuration");
  });
});
