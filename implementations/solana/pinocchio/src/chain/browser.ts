import { parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";
import { isAddress } from "@solana/kit";
import { Kind, State } from "./generated";

export const deploymentUrl = () => "/deployment.json";
export { parseDeployment as deploymentForBrowser };

export function networkDetails(config: Deployment, _visitor: string) {
  return {
    label: config.network === "localnet" ? "Local validator" : "Devnet",
    id: "solana-pinocchio",
    symbol: "SOL",
    faucetUrl: config.faucetUrl,
  } as const;
}

export function recipientAddress(recipient: string) {
  if (!isAddress(recipient)) throw new Error("Enter a valid Solana address.");

  return recipient;
}
export const sameAddress = (a: string, b: string) => a === b;
export const creationId = (_owner: string, _operation: string) => "0";

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === Kind.Request ? State[entry.state] : null;
}

// At our confirmation threshold a resolution can still be reorganized.
export const needsRecheck = (entry: Entry) => requestState(entry) !== null;
