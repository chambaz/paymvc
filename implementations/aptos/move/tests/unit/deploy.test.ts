import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync } from "node:fs";
import { Account } from "@aptos-labs/ts-sdk";
import { latestLedger, server } from "../../src/chain/config";
import { readFile } from "node:fs/promises";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn(),
  existsSync: vi.fn(() => true),
}));

it.each([true, false])(
  "checks the pending publication before --replace (saved hash: %s)",
  async (known) => {
    vi.resetModules();
    vi.stubEnv("LOCAL", "0");
    process.argv.push("--replace");
    const key = Account.generate({ legacy: true });
    const owner = key.accountAddress.toStringLong();
    const hash = `0x${"1".repeat(64)}`;
    const record = await readFile("public/deployment.json", "utf8");
    const previous = JSON.parse(record).publishHash;
    vi.mocked(readFileSync).mockImplementation((file) => {
      if (String(file).endsWith("deployer.json"))
        return JSON.stringify({
          network: "testnet",
          address: owner,
          privateKey: key.privateKey.toString(),
        });
      if (String(file).endsWith("publication.json"))
        return JSON.stringify({
          owner,
          previous,
          sequence: "7",
          hash: known ? hash : undefined,
        });
      return record;
    });
    const getAccountTransactions = vi.fn(async () => [
      { type: "user_transaction", sequence_number: "7", hash },
    ]);
    const waitForTransaction = vi
      .fn()
      .mockRejectedValue(new Error("RPC unavailable"));
    vi.mocked(server).mockReturnValueOnce({
      getAccountTransactions,
      waitForTransaction,
    } as unknown as ReturnType<typeof server>);
    vi.mocked(latestLedger).mockResolvedValueOnce({ chain_id: 2 } as Awaited<
      ReturnType<typeof latestLedger>
    >);
    try {
      await expect(import("../../scripts/deploy")).rejects.toThrow(
        "verify the pending publication",
      );
      expect(waitForTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ transactionHash: hash }),
      );
      expect(getAccountTransactions).toHaveBeenCalledTimes(known ? 0 : 1);
      expect(execFileSync).not.toHaveBeenCalled();
      expect(writeFileSync).not.toHaveBeenCalled();
    } finally {
      process.argv.pop();
      vi.unstubAllEnvs();
    }
  },
);
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: vi.fn(),
  latestLedger: vi.fn(async () => ({ chain_id: 1 })),
}));

it("does not publish over a record with a missing publication hash", async () => {
  vi.resetModules();
  vi.stubEnv("LOCAL", "0");
  const key = Account.generate({ legacy: true });
  vi.mocked(readFileSync)
    .mockReturnValueOnce(
      JSON.stringify({
        network: "testnet",
        address: key.accountAddress.toStringLong(),
        privateKey: key.privateKey.toString(),
      }),
    )
    .mockReturnValueOnce("{}");
  vi.mocked(latestLedger).mockResolvedValueOnce({ chain_id: 2 } as Awaited<
    ReturnType<typeof latestLedger>
  >);
  try {
    await expect(import("../../scripts/deploy")).rejects.toThrow("publishHash");
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("rejects a non-Testnet endpoint before CLI execution or writes, even with --replace", async () => {
  vi.resetModules();
  vi.stubEnv("LOCAL", "0");
  process.argv.push("--replace");
  try {
    await expect(import("../../scripts/deploy")).rejects.toThrow("chain ID 2");
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  } finally {
    process.argv.pop();
    vi.unstubAllEnvs();
  }
});

it("does not expose the private RPC URL in a ledger error", async () => {
  vi.resetModules();
  const url = "https://example.invalid/path-marker?key=query-marker";
  vi.stubEnv("LOCAL", "0");
  vi.stubEnv("RPC_URL", url);
  try {
    vi.mocked(latestLedger).mockRejectedValueOnce(new Error(url));
    await expect(import("../../scripts/deploy")).rejects.toThrow(
      /^Could not verify the network\. Check the Aptos endpoint and deployment\.$/,
    );
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
