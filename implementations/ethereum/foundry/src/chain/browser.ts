import { parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";
import { networkFor, networkForLocation } from "../networks";
import { isAddress } from "viem";
import { Kind } from "./payments";

const selectedNetwork = () =>
  networkForLocation(window.location, import.meta.env.VITE_NETWORK);
export const deploymentUrl = () =>
  `/deployments/${selectedNetwork().deployment}`;
export function deploymentForBrowser(record: unknown) {
  const local = import.meta.env.VITE_DEPLOYMENT_URL === "/local.json";
  const config = parseDeployment(record);
  if (config.chainId !== (local ? 31337 : selectedNetwork().chain.id))
    throw new Error("Deployment does not match the selected network.");
  return config;
}
export function networkDetails(config: Deployment, _visitor: string) {
  const network = networkFor(config.chainId);
  return {
    label: network.label,
    id: network.id,
    symbol: network.chain.nativeCurrency.symbol,
    faucetUrl: config.faucetUrl,
  };
}

export function recipientAddress(recipient: string) {
  if (!isAddress(recipient)) throw new Error("Enter a valid Ethereum address.");

  return recipient;
}
export const sameAddress = (a: string, b: string) =>
  a.toLowerCase() === b.toLowerCase();
export const creationId = (_owner: string, _operation: string) => "";

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === Kind.Request
    ? ["Pending", "Paid", "Declined"][entry.state]!
    : null;
}

// At our confirmation threshold a resolution can still be reorganized.
export const needsRecheck = (entry: Entry) => requestState(entry) !== null;
