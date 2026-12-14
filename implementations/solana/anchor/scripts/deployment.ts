import { existsSync, readFileSync } from "node:fs";
import { parseDeployment } from "../src/chain/config";
import { PAYMVC_PROGRAM_ADDRESS } from "../src/chain/generated";

export function deploymentTarget(local: boolean, replace: boolean) {
  const publicRpcUrl = local
    ? "http://127.0.0.1:8899"
    : "https://api.devnet.solana.com";
  if (local) return { publicRpcUrl, rpcUrl: publicRpcUrl };
  const path = "public/deployment.json";
  if (existsSync(path)) {
    const previous = parseDeployment(JSON.parse(readFileSync(path, "utf8")));
    if (previous.network !== "devnet")
      throw new Error("Expected a Devnet deployment record.");
    if (previous.program !== PAYMVC_PROGRAM_ADDRESS && !replace)
      throw new Error(
        "A different program is recorded. Use --replace to start a new deployment.",
      );
  }
  return { publicRpcUrl, rpcUrl: process.env.RPC_URL ?? publicRpcUrl };
}
