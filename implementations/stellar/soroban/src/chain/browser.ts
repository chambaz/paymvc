import { parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";
import { isAddress } from "./session";

export const deploymentUrl = () => "/deployment.json";
export { parseDeployment as deploymentForBrowser };

export function networkDetails(config: Deployment, visitor: string) {
  return {
    label: config.network === "localnet" ? "Local validator" : "Testnet",
    id: "stellar",
    symbol: "XLM",
    faucetUrl: `${config.faucetUrl}?addr=${visitor}`,
  } as const;
}

export function recipientAddress(recipient: string) {
  if (!isAddress(recipient))
    throw new Error("Enter a valid Stellar account or contract address.");

  return recipient;
}
export const sameAddress = (a: string, b: string) => a === b;
export const creationId = (_owner: string, _operation: string) => "0";

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === "Request" ? entry.state : null;
}

export const needsRecheck = (entry: Entry) => requestState(entry) === "Pending";
