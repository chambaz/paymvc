import type { Deployment } from "../src/chain/config";
import type { Step } from "../src/chain/deploy";

export type Journal = {
  networkHash: string;
  replaces?: string;
  credits?: Step;
  paymvc?: Step;
  published?: boolean;
};

/** Never let an old journal overwrite a different published pair. */
export function deploymentPlan(
  networkHash: string,
  record: Deployment | undefined,
  saved: Journal | undefined,
  replace: boolean,
) {
  const current = record?.networkHash === networkHash ? record : undefined;
  if (saved?.networkHash === networkHash) {
    if (saved.credits && !saved.credits.nonce && !saved.paymvc) {
      throw new Error(
        "Inspect the unfinished legacy deployment before migrating the journal.",
      );
    }
    const published =
      saved.published ||
      (saved.paymvc && saved.paymvc.address === current?.address);
    if (!published && saved.credits) {
      if (saved.replaces !== current?.address)
        throw new Error("The public deployment changed during deployment.");
      if (!replace || !(saved.credits.failed || saved.paymvc?.failed))
        return saved;
    }
    if (published && !current && !replace)
      throw new Error("Restore the public record before deploying.");
  }
  if (current && !replace) return null;
  return { networkHash, replaces: current?.address } satisfies Journal;
}
