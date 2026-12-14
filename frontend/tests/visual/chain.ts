// Only the visual server resolves @chain imports here. Exercise App, the real
// session lock and the query cache without a wallet, network or signing key.
export const deploymentUrl = () => "data:application/json,{}";
export const deploymentForBrowser = () => ({});
export const deploymentKey = () => "visual-session";
export const networkDetails = () => ({
  id: "ethereum",
  symbol: "ETH",
  label: "UI fixture",
});
export const accountFor = () => ({
  address: "0x0000000000000000000000000000000000000001",
});
export const operationId = () => crypto.randomUUID();
export const creationId = (_visitor: string, operation: string) => operation;
export const sameAddress = (a: string, b: string) => a === b;
export const recipientAddress = (address: string) => address;
export const parseAmount = BigInt;
export const readableError = (error: Error) => error.message;
export const needsRecheck = () => false;
export const requestState = () => null;
export const readContacts = () => ({ addresses: [] });
export const newSession = () => ({ ready: true, intent: null, journal: {} });
export const loadSession = () =>
  JSON.parse(localStorage.getItem(deploymentKey()) ?? "null") ?? newSession();
export const saveSession = (session: unknown) =>
  localStorage.setItem(deploymentKey(), JSON.stringify(session));
export const formatNative = String;
export const fundingBudget = () => ({ balance: 1n, required: 1n });
export class UnknownOutcome extends Error {}
export class BroadcastUnavailable extends Error {}
export class ResultPending extends Error {}

let paid = false;
export async function readDashboard() {
  if (paid && !localStorage.getItem("available")) throw new Error("Offline");
  return { entries: [], count: 0n, balance: paid ? 93n : 100n };
}

export function payments(
  _config: unknown,
  session: { journal: Record<string, { confirmed: boolean }> },
  persist: () => void,
) {
  return {
    async execute({ operation }: { operation: string }) {
      session.journal[operation] = { confirmed: false };
      persist();
      if (location.search === "?pending")
        await new Promise((resolve) =>
          window.addEventListener("finish-payment", resolve, { once: true }),
        );
      if (location.search === "?confirmed") {
        paid = true;
        return;
      }
      throw new UnknownOutcome(`No receipt for ${"a".repeat(160)}`);
    },
  };
}
