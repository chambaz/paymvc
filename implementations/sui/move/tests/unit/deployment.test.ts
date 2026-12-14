import { beforeEach, expect, it, vi } from "vitest";
import { normalizeSuiAddress } from "@mysten/sui/utils";
import type { Deployment } from "../../src/chain/config";

const client = {
  getChainIdentifier: vi.fn(),
  getObject: vi.fn(),
  stateService: { getCoinInfo: vi.fn() },
};
vi.mock("../../src/chain/config", async (original) => ({
  ...(await original<typeof import("../../src/chain/config")>()),
  server: () => client,
}));
const { verifyDeployment } = await import("../../src/chain/payments");

let id = 0;
/** A fresh deployment record. */
function deployment(): Deployment {
  id++;
  return {
    network: "localnet",
    rpcUrl: "http://127.0.0.1:9000",
    chainIdentifier: "chain",
    package: normalizeSuiAddress("1"),
    app: normalizeSuiAddress(String(100 + id)),
    packageDigest: "digest",
    immutableDigest: "destroyed",
    faucetUrl: "http://127.0.0.1:9123/gas",
  };
}
/** The registry metadata of the credits coin. */
const coin = (decimals: number, metadataCapState: number) =>
  client.stateService.getCoinInfo.mockResolvedValue({
    response: { metadata: { decimals, metadataCapState } },
  });

beforeEach(() => {
  vi.resetAllMocks();
  client.getChainIdentifier.mockResolvedValue({ chainIdentifier: "chain" });
  client.getObject.mockImplementation(async ({ objectId }) =>
    objectId === normalizeSuiAddress("1")
      ? { object: { digest: "digest" } }
      : {
          object: {
            type: `${normalizeSuiAddress("1")}::paymvc::App<${normalizeSuiAddress("1")}::credits::CREDITS>`,
            owner: { $kind: "Shared" },
          },
        },
  );
  coin(0, 3);
});

it("accepts the published package, app, and registered zero-decimal coin", async () => {
  await expect(verifyDeployment(deployment())).resolves.toBeUndefined();
});
it("checks replacement package identity even with the same App ID", async () => {
  const current = deployment();
  await verifyDeployment(current);
  await expect(
    verifyDeployment({ ...current, package: normalizeSuiAddress("2") }),
  ).rejects.toThrow("Deployment verification failed");
});
it("rejects a coin with decimals or with metadata that can still change", async () => {
  coin(9, 3);
  await expect(verifyDeployment(deployment())).rejects.toThrow(
    "Deployment verification failed",
  );
  coin(0, 2);
  await expect(verifyDeployment(deployment())).rejects.toThrow(
    "Deployment verification failed",
  );
});
it("rejects a coin with no registry metadata", async () => {
  client.stateService.getCoinInfo.mockResolvedValue({ response: {} });
  await expect(verifyDeployment(deployment())).rejects.toThrow(
    "Deployment verification failed",
  );
});
it("rejects another package digest", async () => {
  client.getObject.mockResolvedValueOnce({ object: { digest: "other" } });
  await expect(verifyDeployment(deployment())).rejects.toThrow(
    "Deployment verification failed",
  );
});
