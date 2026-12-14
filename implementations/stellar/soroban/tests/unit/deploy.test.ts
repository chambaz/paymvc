import { createHash } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import record from "../../public/deployment.json";

const mocks = vi.hoisted(() => ({
  cli: vi.fn(),
  mkdir: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  rename: vi.fn(),
  entries: vi.fn(),
  budget: vi.fn(),
  token: vi.fn(),
  verify: vi.fn(),
  network: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFileSync: mocks.cli }));
vi.mock("node:fs", () => ({
  existsSync: (path: string) =>
    path === "public/deployment.json" ||
    (process.argv.includes("--replace") &&
      (path.endsWith(".salt") || path.endsWith("deployer.toml"))),
}));
vi.mock("node:fs/promises", () => ({
  mkdir: mocks.mkdir,
  readFile: mocks.read,
  writeFile: mocks.write,
  rename: mocks.rename,
}));
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: () => ({
    getNetwork: mocks.network,
    getLedgerEntries: mocks.entries,
  }),
}));
vi.mock("../../src/chain/payments", () => ({
  verifyDeployment: mocks.verify,
  fundingBudget: mocks.budget,
  readApp: mocks.token,
}));

const hash = createHash("sha256").update("wasm").digest("hex");
const saved = { ...record, codeHash: hash, tokenHash: hash };
const privateUrl = "https://provider.invalid/private?key=sentinel";
const originalExitCode = process.exitCode;
const originalArgs = process.argv;
beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubEnv("LOCAL", "0");
  vi.stubEnv("RPC_URL", privateUrl);
  process.argv = ["node", "deploy.ts"];
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.network.mockResolvedValue({ passphrase: record.passphrase });
  mocks.read.mockImplementation(async (path: string) =>
    path === "public/deployment.json" ? JSON.stringify(saved) : "wasm",
  );
});
afterEach(() => {
  process.exitCode = originalExitCode;
  process.argv = originalArgs;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([false, true])(
  "verifies the public record before creating private state (changed WASM: %s)",
  async (changed) => {
    if (changed) mocks.read.mockResolvedValueOnce("different wasm");
    await import("../../scripts/deploy");
    expect(mocks.verify).toHaveBeenCalledWith({ ...saved, rpcUrl: privateUrl });
    expect(mocks.cli).not.toHaveBeenCalled();
    expect(mocks.mkdir).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
    if (changed)
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining("--replace"),
      );
    else
      expect(console.log).toHaveBeenCalledWith(
        expect.stringContaining(record.contract),
      );
  },
);

it("does not fall through to publication if the public app cannot be verified", async () => {
  mocks.verify.mockRejectedValue(new Error(privateUrl));
  await import("../../scripts/deploy");
  expect(process.exitCode).toBe(1);
  expect(mocks.cli).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
  expect(vi.mocked(console.error).mock.calls.flat().join()).not.toContain(
    "sentinel",
  );
});

it("checks the network even for explicit replacement", async () => {
  process.argv.push("--replace");
  mocks.network.mockResolvedValue({ passphrase: "wrong" });
  await import("../../scripts/deploy");
  expect(process.exitCode).toBe(1);
  expect(mocks.cli).not.toHaveBeenCalled();
  expect(mocks.write).not.toHaveBeenCalled();
});

it("resumes a replacement after the CLI lost the deployment reply", async () => {
  process.argv.push("--replace");
  const replacement = StrKey.encodeContract(Buffer.alloc(32, 1));
  const salt = "ab".repeat(32);
  mocks.read.mockImplementation(async (path: string) => {
    if (path.endsWith(".salt")) return salt;
    return path.endsWith(".json") ? JSON.stringify(saved) : "wasm";
  });
  mocks.budget.mockResolvedValue({ balance: 2_000_000_000n });
  mocks.cli.mockImplementation((_cmd, args: string[]) => {
    if (args.includes("upload")) return hash;
    if (args.includes("id")) return replacement;
    if (args.includes("deploy")) throw new Error("duplicate deployment");
    return "deployer";
  });
  mocks.entries.mockResolvedValue({ entries: [{}] });
  mocks.token.mockResolvedValue(StrKey.encodeContract(Buffer.alloc(32, 2)));
  await import("../../scripts/deploy");
  expect(mocks.cli.mock.calls.some(([, args]) => args.includes("deploy"))).toBe(
    false,
  );
  expect(mocks.verify).toHaveBeenCalledWith(
    expect.objectContaining({ contract: replacement, rpcUrl: privateUrl }),
  );
  const output = mocks.write.mock.calls.find(
    ([path]) => path === "public/deployment.json.tmp",
  );
  expect(JSON.parse(output![1])).toMatchObject({
    contract: replacement,
    rpcUrl: record.rpcUrl,
  });
  expect(mocks.rename).toHaveBeenCalledWith(
    "public/deployment.json.tmp",
    "public/deployment.json",
  );
});
