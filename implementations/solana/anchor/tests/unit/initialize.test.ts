import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEVNET_GENESIS_HASH } from "../../src/chain/config";
import { deploymentTarget } from "../../scripts/deployment";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  readMint: vi.fn(),
  verify: vi.fn(),
  remove: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  status: vi.fn(),
}));
vi.mock("node:fs", () => ({
  existsSync: () => true,
  readFileSync: mocks.read,
  rmSync: mocks.remove,
  writeFileSync: mocks.write,
}));
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  createRpc: mocks.rpc,
}));
vi.mock("../../src/chain/payments", () => ({
  readMint: mocks.readMint,
  verifyDeployment: mocks.verify,
}));
const argv = process.argv;
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  process.argv = [...argv, "--local"];
  vi.stubEnv("RPC_URL", "https://remote.invalid/private?secret=marker");
  mocks.read.mockReturnValue(
    JSON.stringify({
      hash: "1".repeat(64),
      lastValidBlockHeight: "100",
      raw: "saved",
    }),
  );
  mocks.status.mockResolvedValue({ context: { slot: 200n }, value: [null] });
  mocks.rpc.mockReturnValue({
    getGenesisHash: () => ({ send: async () => DEVNET_GENESIS_HASH }),
    getSignatureStatuses: () => ({ send: mocks.status }),
    getEpochInfo: () => ({
      send: async () => ({ blockHeight: 101n, absoluteSlot: 150n }),
    }),
  });
  mocks.readMint.mockResolvedValueOnce({ exists: false });
});
afterEach(() => {
  process.argv = argv;
  vi.unstubAllEnvs();
});
it("contacts only loopback and verifies a landed mint after history pruning", async () => {
  mocks.readMint.mockResolvedValueOnce({ exists: true });
  await import("../../scripts/initialize");
  expect(mocks.rpc.mock.calls).toEqual([["http://127.0.0.1:8899"]]);
  expect(mocks.readMint).toHaveBeenLastCalledWith(expect.anything(), 150n);
  expect(mocks.verify).toHaveBeenCalledWith(expect.anything(), 150n);
  expect(mocks.remove).toHaveBeenCalledOnce();
  expect(mocks.write.mock.calls[0]![1]).not.toContain("marker");
});
it("retains the signed initialization when the expiry bank is unavailable", async () => {
  mocks.readMint.mockRejectedValueOnce(
    new Error("Minimum context slot not reached"),
  );
  await expect(import("../../scripts/initialize")).rejects.toThrow(
    /Minimum context/,
  );
  expect(mocks.remove).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});
it("requires explicit replacement before targeting another program", () => {
  mocks.read.mockReturnValue(
    JSON.stringify({
      network: "devnet",
      rpcUrl: "https://api.devnet.solana.com",
      program: "11111111111111111111111111111111",
      genesisHash: DEVNET_GENESIS_HASH,
      faucetUrl: "https://faucet.solana.com",
    }),
  );
  expect(() => deploymentTarget(false, false)).toThrow(/--replace/);
  expect(deploymentTarget(false, true).publicRpcUrl).toBe(
    "https://api.devnet.solana.com",
  );
  expect(mocks.rpc).not.toHaveBeenCalled();
});
