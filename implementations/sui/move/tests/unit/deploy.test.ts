import { expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { verifyDeployment } from "../../src/chain/payments";
import current from "../../public/deployment.json";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  existsSync: () => true,
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}));
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: () => ({ getChainIdentifier: async () => current }),
}));
vi.mock("../../src/chain/payments", () => ({ verifyDeployment: vi.fn() }));

it("verifies replacement B without replaying old build A's saved publication", async () => {
  vi.stubEnv("LOCAL", "0");
  vi.stubEnv("RPC_URL", current.rpcUrl);
  vi.mocked(readFileSync).mockImplementation((path) =>
    path === "public/deployment.json" ? JSON.stringify(current) : "publish-A",
  );
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("finished");
  });
  try {
    await expect(import("../../scripts/deploy")).rejects.toThrow("finished");
    expect(exit).toHaveBeenCalledWith(0);
    expect(verifyDeployment).toHaveBeenCalledWith(current);
    expect(readFileSync).toHaveBeenCalledTimes(1);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  } finally {
    exit.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("keeps the record and hides private RPC details if verification fails", async () => {
  vi.resetModules();
  const url = "https://example.invalid/path-marker?key=query-marker";
  vi.stubEnv("LOCAL", "0");
  vi.stubEnv("RPC_URL", url);
  vi.mocked(readFileSync).mockReturnValue(JSON.stringify(current));
  vi.mocked(verifyDeployment).mockRejectedValueOnce(new Error(url));
  try {
    await expect(import("../../scripts/deploy")).rejects.toThrow(
      /^Could not verify the recorded package and App\. Check the Sui endpoint and deployment\.$/,
    );
    expect(execFileSync).not.toHaveBeenCalled();
    expect(writeFileSync).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
