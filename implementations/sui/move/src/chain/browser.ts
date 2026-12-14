import { parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";
import { isValidSuiAddress, normalizeSuiAddress } from "@mysten/sui/utils";

export const deploymentUrl = () => "/deployment.json";
export { parseDeployment as deploymentForBrowser };

export function networkDetails(config: Deployment, _visitor: string) {
  return {
    label: config.network === "localnet" ? "Local validator" : "Testnet",
    id: "sui",
    symbol: "SUI",
    faucetUrl: config.faucetUrl,
  } as const;
}

export function recipientAddress(recipient: string) {
  recipient = normalizeSuiAddress(recipient.trim());
  if (!isValidSuiAddress(recipient))
    throw new Error("Enter a valid Sui account address.");

  return recipient;
}
export const sameAddress = (a: string, b: string) => a === b;
export const creationId = (_owner: string, _operation: string) => "";

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === "Request" ? entry.state : null;
}

export const needsRecheck = (entry: Entry) => requestState(entry) === "Pending";
