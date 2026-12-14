import { expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  addressFromBase58,
  hashFromBase58,
  type WaitForTransactionReceiptOptions,
} from "@thruputchain/client";
import { deploymentPlan } from "../../scripts/deployment";
import type { Client } from "../../src/chain/config";
import { deployContract, type Step } from "../../src/chain/deploy";
import { newSession, signerFor } from "../../src/chain/session";
import { config } from "./fixture";

const { networkHash } = config;

it("uses a private RPC without exposing it or replacing the public record on discovery failure", async () => {
  mkdirSync(".local", { recursive: true });
  const cwd = mkdtempSync(".local/deploy-test-");
  const calls: string[] = [];
  const server = createServer((request, response) => {
    calls.push(request.url!);
    response.writeHead(400).end(request.url);
  });
  try {
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No loopback port");
    const marker = "/private-path?token=private-query";
    mkdirSync(`${cwd}/public`);
    const path = `${cwd}/public/deployment.json`;
    writeFileSync(path, JSON.stringify(config));
    const run = promisify(execFile)(
      process.execPath,
      ["--import", "tsx", resolve("scripts/deploy.ts")],
      {
        cwd,
        env: {
          ...process.env,
          RPC_URL: `http://127.0.0.1:${address.port}${marker}`,
          FUTURENET_NETWORK_HASH: networkHash,
        },
      },
    );
    await expect(run).rejects.toMatchObject({
      code: 1,
      stdout: "",
      stderr: expect.stringMatching(/^Deployment stopped\.[^\n]*\n$/),
    });
    const { stderr } = await run.catch((error) => error);
    expect(stderr).not.toMatch(/private-path|private-query/);
    expect(calls).toContain(marker);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(config));
  } finally {
    server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("checks the published pair without a private journal and starts a new pair only on replacement or reset", () => {
  expect(deploymentPlan(networkHash, config, undefined, false)).toBeNull();
  expect(deploymentPlan(networkHash, config, undefined, true)).toEqual({
    networkHash,
    replaces: config.address,
  });
  expect(
    deploymentPlan("reset", config, { networkHash, published: true }, false),
  ).toEqual({ networkHash: "reset" });
});

function fixture() {
  const account = signerFor(newSession(config));
  const rpc = {
    discovery: { network: { networkHash: hashFromBase58(networkHash) } },
    getChainTip: vi.fn().mockResolvedValue({ blockHeight: 10n }),
    waitForTransactionReceipt: vi.fn(),
    getBalance: vi.fn(),
    getContractDeployment: vi
      .fn()
      .mockResolvedValue({ deployment: null, stateBlockHeight: 11n }),
    getTransactionReceipt: vi.fn().mockResolvedValue(null),
    getTransactionStatus: vi.fn().mockResolvedValue({ status: "unknown" }),
    sendTransaction: vi.fn().mockRejectedValue(new Error("reply lost")),
  };
  let step: Step | undefined;
  const run = () =>
    deployContract(
      rpc as unknown as Client,
      account,
      new Uint8Array([1, 2, 3]),
      structuredClone(step),
      (s) => {
        step = structuredClone(s);
      },
      config.credits,
    );
  return { rpc, run, saved: () => step! };
}

it("saves the signed deployment before dispatch and finds it after a lost reply", async () => {
  const { rpc, run, saved } = fixture();
  rpc.sendTransaction.mockImplementationOnce(async ({ signedTransaction }) => {
    expect(saved().raw).toBe(
      `0x${Buffer.from(signedTransaction).toString("hex")}`,
    );
    expect(saved().hash).toBeTruthy();
    throw new Error("reply lost");
  });
  await expect(run()).rejects.toThrow("reply lost");
  rpc.getContractDeployment.mockResolvedValue({
    deployment: { hash: addressFromBase58(saved().contractHash) },
  });
  await expect(run()).resolves.toEqual(saved());
  expect(rpc.sendTransaction).toHaveBeenCalledOnce();
});

it("records the commitment before returning a successful deployment", async () => {
  const { rpc, run, saved } = fixture();
  rpc.sendTransaction.mockImplementation(async () => ({
    admission: "accepted",
    transactionHash: hashFromBase58(saved().hash!),
  }));
  rpc.waitForTransactionReceipt.mockImplementation(
    async (_hash, options: WaitForTransactionReceiptOptions) => {
      options.onStatus?.({ status: "committed", blockHeight: 12n });
      expect(saved().blockHeight).toBe("12");
      return { blockHeight: 12n, execution: { result: "return" } };
    },
  );
  await expect(run()).resolves.toMatchObject({ blockHeight: "12" });
});

it("replays identical bytes until a post-expiry absence proof allows a new signature at the same address", async () => {
  const { rpc, run, saved } = fixture();
  await expect(run()).rejects.toThrow("reply lost");
  const first = saved();
  await expect(run()).rejects.toThrow("reply lost");
  expect(rpc.sendTransaction.mock.calls[1]).toEqual(
    rpc.sendTransaction.mock.calls[0],
  );
  rpc.getContractDeployment.mockResolvedValue({
    deployment: null,
    stateBlockHeight: 10000n,
  });
  rpc.getChainTip.mockResolvedValue({ blockHeight: 10001n });
  await expect(run()).rejects.toThrow("reply lost");
  expect(saved().address).toBe(first.address);
  expect(saved().hash).not.toBe(first.hash);
});

it("keeps Credits and the predicted app on AlreadyInitialized until a proven failure and explicit replacement", async () => {
  const { rpc, run, saved } = fixture();
  rpc.sendTransaction.mockRejectedValueOnce(new Error("AlreadyInitialized"));
  await expect(run()).rejects.toThrow("AlreadyInitialized");
  const credits = { ...saved(), address: config.credits };
  const journal = () => ({
    networkHash,
    credits,
    paymvc: saved(),
    replaces: config.address,
  });
  expect(deploymentPlan(networkHash, config, journal(), true)).toEqual(
    journal(),
  );
  expect(() =>
    deploymentPlan(
      networkHash,
      { ...config, address: config.credits },
      journal(),
      false,
    ),
  ).toThrow("changed");
  rpc.getTransactionReceipt.mockResolvedValue({
    blockHeight: 11n,
    execution: { result: "abort" },
  });
  await expect(run()).rejects.toThrow("receipt");
  expect(saved().failed).toBe(true);
  expect(deploymentPlan(networkHash, config, journal(), false)).toEqual(
    journal(),
  );
  expect(
    deploymentPlan(networkHash, config, journal(), true),
  ).not.toHaveProperty("credits");
  expect(rpc.sendTransaction).toHaveBeenCalledOnce();
});

it("does not resubmit after a committed deployment temporarily disappears from the RPC", async () => {
  const { rpc, run, saved } = fixture();
  await expect(run()).rejects.toThrow("reply lost");
  rpc.getTransactionStatus.mockResolvedValueOnce({
    status: "committed",
    blockHeight: 12n,
  });
  await expect(run()).rejects.toThrow("committed");
  expect(saved().blockHeight).toBe("12");
  await expect(run()).rejects.toThrow("committed");
  expect(rpc.sendTransaction).toHaveBeenCalledOnce();
});
