import { parseAddress, toBase58 } from "@thruputchain/client";
import { parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";

export const deploymentUrl = () => "/deployment.json";
export { parseDeployment as deploymentForBrowser };

export function networkDetails(config: Deployment, _visitor: string) {
  return {
    label: config.network === "localnet" ? "Local node" : "Futurenet",
    id: "thruput",
    symbol: "native tokens",
    faucetUrl: config.faucetUrl,
  } as const;
}

export function recipientAddress(input: string) {
  try {
    return toBase58(parseAddress(input));
  } catch {
    throw new Error(
      "Enter a complete Thruput address in base58 or Z StrKey format.",
    );
  }
}
export const sameAddress = (a: string, b: string) => a === b;
export const creationId = (_owner: string, _operation: string) => "";

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === 1
    ? ["Pending", "Paid", "Declined"][entry.state]!
    : null;
}

export const needsRecheck = (entry: Entry) => requestState(entry) === "Pending";
