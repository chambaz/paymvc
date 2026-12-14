import { beforeEach, expect, it, vi } from "vitest";
import {
  TransactionReceiptNotFoundError,
  ContractFunctionRevertedError,
  decodeFunctionData,
  encodeErrorResult,
  keccak256,
  maxUint256,
  recoverTypedDataAddress,
  serializeSignature,
  type Hex,
} from "viem";
import { parseDeployment } from "../../src/chain/config";
import { paymvcAbi } from "../../src/chain/generated/paymvcAbi";
import {
  entryId,
  Kind,
  payments,
  readContacts,
  readDashboard,
  State,
} from "../../src/chain/payments";
import {
  accountFor,
  newSession,
  operationId,
  validateOperation,
  type Intent,
} from "../../src/chain/session";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  transact: vi.fn(),
  receipt: vi.fn(),
  count: vi.fn(),
  broadcast: vi.fn(),
}));
/** The receipt that a confirmed transaction returns. Reads after it use its block. */
const receipt = { blockNumber: 9n };
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  publicClient: (deployment: { chainId: number }) => ({
    getChainId: async () => deployment.chainId,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1n }),
    getBalance: async () => 10n ** 18n,
    getCode: async () => "0x1234",
    getBlockNumber: async () => 10n,
    getBlock: async ({ blockTag }: { blockTag: string }) => ({
      number: blockTag === "safe" ? 9n : 10n,
    }),
    readContract: mocks.read,
    getTransactionReceipt: mocks.receipt,
    getTransactionCount: mocks.count,
    sendRawTransaction: mocks.broadcast,
  }),
}));
vi.mock("../../src/chain/transactions", async (original) => ({
  ...(await original<typeof import("../../src/chain/transactions")>()),
  transact: mocks.transact,
}));
const config = parseDeployment({
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:8545",
  address: `0x${"1".repeat(40)}`,
  token: `0x${"2".repeat(40)}`,
  codeHash: keccak256("0x1234"),
  deploymentBlock: "1",
  faucetUrl: "https://example.com",
});
const session = newSession(config);
const owner = accountFor(session).address;
const intent: Intent = {
  action: "send",
  recipient: accountFor(newSession(config)).address,
  amount: "7",
  id: "",
  operation: operationId(),
};
const notFound = new ContractFunctionRevertedError({
  abi: paymvcAbi,
  data: encodeErrorResult({ abi: paymvcAbi, errorName: "NotFound" }),
  functionName: "entry",
});
let entry:
  | {
      from: string;
      to: string;
      operation: Hex;
      amount: bigint;
      kind: number;
      state: number;
    }
  | undefined;
const run = (next: Intent = intent) =>
  payments(
    config,
    session,
    () => {},
    () => {},
  ).execute(next);
/** The calldata of the transaction that `execute` asked to sign. */
const signed = () =>
  decodeFunctionData({
    abi: paymvcAbi,
    data: mocks.transact.mock.calls[0]![6] as Hex,
  });
beforeEach(() => {
  vi.resetAllMocks();
  session.journal = {};
  entry = {
    from: owner,
    to: intent.recipient,
    operation: intent.operation,
    amount: 7n,
    kind: Kind.Transfer,
    state: State.Paid,
  };
  mocks.read.mockImplementation(async ({ functionName }) => {
    if (functionName === "token") return config.token;
    if (functionName === "decimals") return 0;
    if (functionName === "entry") {
      if (!entry) throw notFound;
      return entry;
    }
    if (functionName === "balanceOf") return 100n;
    if (functionName === "nonces") return 4n;
    if (functionName === "eip712Domain")
      return ["0x0f", "PayMVC Demo Credits", "1", 31337n, config.token];
    throw new Error(`Unexpected read: ${functionName}`);
  });
  mocks.transact.mockResolvedValue(receipt);
});
it("excludes a proposed Monad payment and registration from confirmed reads", async () => {
  const monad = { ...config, chainId: 10143 } as const;
  mocks.read.mockImplementation(async ({ functionName, blockNumber }) => {
    const proposed = blockNumber !== 9n;
    if (functionName === "balanceOf") return proposed ? 93n : 100n;
    if (functionName === "profiles") return proposed ? [intent.recipient] : [];
    if (functionName === "activity") return [entry];
    return proposed ? 1n : 0n;
  });
  expect(await readDashboard(monad, session, 50)).toMatchObject({
    balance: 100n,
    entries: [],
    blockNumber: 9n,
  });
  expect((await readContacts(monad, session, 0n)).addresses).toEqual([]);
});
it("checks Monad setup and payment effects at safe or the confirmed receipt block", async () => {
  const monad = { ...config, chainId: 10143 } as const;
  const wallet = newSession(monad);
  const app = payments(
    monad,
    wallet,
    () => {},
    () => {},
  );
  const request = { ...intent, action: "request" } as const;
  const reads: [string, string | bigint][] = [];
  mocks.read.mockImplementation(
    async ({ functionName, blockTag, blockNumber }) => {
      if (functionName === "token") return monad.token;
      if (functionName === "decimals") return 0;
      reads.push([functionName, blockNumber ?? blockTag]);
      if (functionName === "registered") return blockNumber === 9n;
      if (functionName === "entry" && blockNumber === 9n)
        return {
          ...entry,
          from: accountFor(wallet).address,
          kind: Kind.Request,
          state: State.Pending,
        };
      throw notFound;
    },
  );
  await app.setup();
  await app.execute(request);
  expect(reads).toEqual([
    ["registered", "safe"],
    ["registered", "safe"],
    ["registered", 9n],
    ["entry", "safe"],
    ["entry", "safe"],
    ["entry", 9n],
  ]);
});

it("accepts a saved confirmation and matching effect without receipt history", async () => {
  session.journal[intent.operation] = {
    raw: "0x1234",
    hash: keccak256("0x1234"),
    confirmed: true,
  };
  await run();
  expect(mocks.transact).not.toHaveBeenCalled();
  entry!.amount = 8n;
  await expect(run()).rejects.toThrow("does not match");
});
it("reconciles the saved transaction and verifies the existing entry", async () => {
  session.journal[intent.operation] = {
    raw: "0x1234",
    hash: keccak256("0x1234"),
    confirmed: false,
  };
  await run();
  expect(mocks.transact).toHaveBeenCalledTimes(1);
  expect(mocks.read).toHaveBeenCalledWith(
    expect.objectContaining({
      functionName: "entry",
      args: [owner, intent.operation],
    }),
  );
});
it.each(["to", "amount", "kind"] as const)(
  "rejects a mismatched %s on an existing entry",
  async (field) => {
    if (field === "amount") entry!.amount = 8n;
    else if (field === "kind") entry!.kind = Kind.Request;
    else entry!.to = `0x${"9".repeat(40)}`;
    await expect(run()).rejects.toThrow("does not match");
  },
);
it("signs one send with a permit for exactly this payment", async () => {
  const created = entry;
  entry = undefined;
  mocks.transact.mockImplementation(async () => {
    entry = created;
    return receipt;
  });
  await run();
  expect(mocks.transact).toHaveBeenCalledTimes(1);
  const { functionName, args } = signed();
  expect(functionName).toBe("send");
  const [to, amount, operation, deadline, v, r, s] = args as [
    string,
    bigint,
    Hex,
    bigint,
    number,
    Hex,
    Hex,
  ];
  expect([to, amount, operation]).toEqual([
    intent.recipient,
    7n,
    intent.operation,
  ]);
  expect(deadline).toBe(maxUint256);
  const signer = await recoverTypedDataAddress({
    domain: {
      name: "PayMVC Demo Credits",
      version: "1",
      chainId: 31337,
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
      value: 7n,
      nonce: 4n,
      deadline,
    },
    signature: serializeSignature({ r, s, v: BigInt(v) }),
  });
  expect(signer).toBe(owner);
});
it("never signs a new permit for a saved transaction", async () => {
  session.journal[intent.operation] = {
    raw: "0x1234",
    hash: keccak256("0x1234"),
    confirmed: false,
  };
  const created = entry;
  entry = undefined;
  mocks.transact.mockImplementation(async () => {
    entry = created;
    return receipt;
  });
  await run();
  expect(mocks.transact.mock.calls[0]![6]).toBe("0x");
  expect(mocks.read).not.toHaveBeenCalledWith(
    expect.objectContaining({ functionName: "nonces" }),
  );
});
it("reports a pending result when the entry is not visible yet", async () => {
  entry = undefined;
  await expect(run()).rejects.toThrow("still updating");
});
it("reads at the receipt's block when the latest read lacks the effect", async () => {
  const created = entry;
  entry = undefined;
  mocks.transact.mockImplementation(async () => receipt);
  mocks.read.mockImplementation(async ({ functionName, blockNumber }) => {
    if (functionName === "entry") {
      if (blockNumber === 9n) return created;
      throw notFound;
    }
    if (functionName === "balanceOf") return 100n;
    if (functionName === "nonces") return 4n;
    if (functionName === "eip712Domain")
      return ["0x0f", "PayMVC Demo Credits", "1", 31337n, config.token];
    if (functionName === "token") return config.token;
    if (functionName === "decimals") return 0;
    throw new Error(`Unexpected read: ${functionName}`);
  });
  await run();
  expect(mocks.read).toHaveBeenLastCalledWith(
    expect.objectContaining({ functionName: "entry", blockNumber: 9n }),
  );
});
it("leaves the result pending when no node serves the receipt's block", async () => {
  entry = undefined;
  mocks.transact.mockImplementation(async () => receipt);
  const original = mocks.read.getMockImplementation()!;
  mocks.read.mockImplementation(async (args) => {
    if (args.functionName === "entry" && args.blockNumber === 9n)
      throw new Error("historical state is not available");
    return original(args);
  });
  await expect(run()).rejects.toThrow("still updating");
});
it("approves a request by its creator and operation ID", async () => {
  const requester = intent.recipient;
  const request = operationId();
  entry = {
    from: requester,
    to: owner,
    operation: request,
    amount: 7n,
    kind: Kind.Request,
    state: State.Pending,
  };
  mocks.transact.mockImplementation(async () => {
    entry!.state = State.Paid;
    return receipt;
  });
  await run({
    ...intent,
    action: "approve",
    id: entryId(requester, request),
  });
  const { functionName, args } = signed();
  expect(functionName).toBe("approve");
  expect(args.slice(0, 2)).toEqual([requester, request]);
  expect(mocks.read).toHaveBeenCalledWith(
    expect.objectContaining({
      functionName: "entry",
      args: [requester.toLowerCase(), request],
    }),
  );
});
it("declines without a permit or a balance check", async () => {
  const request = operationId();
  entry = {
    from: intent.recipient,
    to: owner,
    operation: request,
    amount: 7n,
    kind: Kind.Request,
    state: State.Pending,
  };
  mocks.transact.mockImplementation(async () => {
    entry!.state = State.Declined;
    return receipt;
  });
  await run({
    ...intent,
    action: "decline",
    id: entryId(intent.recipient, request),
  });
  expect(signed().functionName).toBe("decline");
  for (const functionName of ["nonces", "balanceOf"])
    expect(mocks.read).not.toHaveBeenCalledWith(
      expect.objectContaining({ functionName }),
    );
});
it("uses nonzero operation IDs without changing saved ID generation", () => {
  expect(() => validateOperation(`0x${"0".repeat(64)}`)).toThrow("nonzero");
  expect(() => validateOperation(operationId())).not.toThrow();
});

async function savedAttempt() {
  const { transact } = await vi.importActual<
    typeof import("../../src/chain/transactions")
  >("../../src/chain/transactions");
  mocks.transact.mockImplementation(transact);
  const raw = await accountFor(session).signTransaction({
    chainId: config.chainId,
    type: "eip1559",
    to: config.address,
    nonce: 5,
    gas: 100000n,
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
  });
  const hash = keccak256(raw);
  session.journal[intent.operation] = { raw, hash, confirmed: false };
  mocks.receipt.mockRejectedValue(
    new TransactionReceiptNotFoundError({ hash }),
  );
  mocks.count.mockResolvedValue(6);
  return hash;
}
it.each(["send", "approve", "decline"] as const)(
  "keeps a matching %s with missing receipts and a consumed nonce",
  async (action) => {
    const hash = await savedAttempt();
    const request = operationId();
    const next = { ...intent, action };
    if (action !== "send") {
      next.id = entryId(intent.recipient, request);
      entry = {
        from: intent.recipient,
        to: owner,
        operation: request,
        amount: 7n,
        kind: Kind.Request,
        state: action === "approve" ? State.Paid : State.Declined,
      };
    }
    const app = payments(
      { ...config, chainId: 10143 },
      session,
      () => {},
      () => {},
    );
    await expect(app.execute(next)).rejects.toThrow("Outcome unknown");
    expect(session.journal[intent.operation]?.hash).toBe(hash);
    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({ functionName: "entry", blockTag: "safe" }),
    );
    expect(mocks.broadcast).not.toHaveBeenCalled();
    mocks.receipt.mockResolvedValue({
      status: "success",
      transactionHash: hash,
      blockNumber: 9n,
    });
    await app.execute(next);
    expect(session.journal[intent.operation]?.minedHash).toBe(hash);
  },
);
it("settles a reverted signed response when a reorg removed the request", async () => {
  const hash = await savedAttempt();
  entry = undefined;
  mocks.receipt.mockResolvedValue({
    status: "reverted",
    transactionHash: hash,
    blockNumber: 9n,
  });
  await expect(
    run({
      ...intent,
      action: "approve",
      id: entryId(intent.recipient, operationId()),
    }),
  ).rejects.toThrow("failed on-chain");
  expect(session.journal[intent.operation]).toBeUndefined();
  expect(mocks.broadcast).not.toHaveBeenCalled();
});
