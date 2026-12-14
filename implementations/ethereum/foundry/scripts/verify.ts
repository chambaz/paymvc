// Publishes the contracts' source to Sourcify, so explorers show it and anyone can check
// that the deployed bytecode comes from this repository. Sourcify needs no API key and
// supports all four networks.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { networks, type NetworkName } from "../src/networks";

/** Verifies PayMVC and its token. Returns false if Sourcify refused or failed. */
export function verifySource(
  name: NetworkName,
  record: { address: string; token: string },
) {
  const chain = String(networks[name].chain.id);
  let ok = true;
  for (const [address, contract] of [
    [record.address, "contracts/PayMVC.sol:PayMVC"],
    [record.token, "contracts/DemoCredits.sol:DemoCredits"],
  ] as const) {
    const result = spawnSync(
      "forge",
      [
        "verify-contract",
        address,
        contract,
        "--chain",
        chain,
        "--watch",
        "--verifier",
        "sourcify",
      ],
      {
        stdio: process.env.RPC_URL ? "ignore" : "inherit",
        env: { ...process.env, RPC_URL: undefined },
      },
    );
    ok &&= result.status === 0;
  }
  return ok;
}

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  const { networkId, deploymentPath } = await import("./network");
  if (
    !verifySource(networkId, JSON.parse(readFileSync(deploymentPath, "utf8")))
  )
    process.exit(1);
}
