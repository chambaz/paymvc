import { normalizeAddress, parseDeployment, type Deployment } from "./config";
import type { readDashboard } from "./payments";
import { entryId } from "./session";

export const deploymentUrl = () => "/deployment.json";
export function deploymentForBrowser(record: unknown) {
  // VITE_RPC_URL and VITE_APTOS_API_KEY select a keyed Testnet provider; a
  // local node keeps its own URL.
  const testnet =
    typeof record === "object" &&
    record !== null &&
    "network" in record &&
    record.network === "testnet";
  const config = parseDeployment(
    record,
    testnet ? import.meta.env.VITE_RPC_URL : undefined,
    testnet ? import.meta.env.VITE_APTOS_API_KEY : undefined,
  );

  return config;
}

export function networkDetails(config: Deployment, _visitor: string) {
  return {
    label: config.network === "localnet" ? "Local validator" : "Testnet",
    id: "aptos",
    symbol: "APT",
    faucetUrl: config.faucetUrl,
  } as const;
}

export { normalizeAddress as recipientAddress };
export const sameAddress = (a: string, b: string) => a === b;
export const creationId = entryId;

type Entry = Awaited<ReturnType<typeof readDashboard>>["entries"][number];
export function requestState(entry: Entry) {
  return entry.kind === "Request" ? entry.state : null;
}

export const needsRecheck = (entry: Entry) => requestState(entry) === "Pending";
