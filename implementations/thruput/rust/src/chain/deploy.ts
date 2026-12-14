import {
  addressFromBase58,
  assertTransactionAdmission,
  createSubmissionEvidence,
  createWalletClient,
  fromHex0x,
  gasAmount,
  hashFromBase58,
  prepareContractDeployment,
  toBase58,
  toHex0x,
  type PubkeyAccount,
  type TransactionReceipt,
} from "@thruputchain/client";
import {
  deserializeSignedTransaction,
  serializeSignedTransaction,
} from "@thruputchain/client/transaction";
import type { Client } from "./config";
import { PayMVC } from "./generated/paymvc";
import { resendable } from "./transactions";

export type Step = {
  nonce: string;
  address: string;
  contractHash: string;
  raw?: string;
  hash?: string;
  blockHeight?: string;
  failed?: boolean;
};

/** A deployment nonce, unlike a transaction nonce, survives expiry. */
export async function deployContract(
  client: Client,
  account: PubkeyAccount,
  artifact: Uint8Array,
  saved: Step | undefined,
  persist: (step: Step) => void,
  credits?: string,
) {
  const deployment = prepareContractDeployment({
    deployer: account.address,
    contract: artifact,
    deploymentNonce: saved && fromHex0x(saved.nonce),
  });
  const { address } = deployment;
  const step = saved ?? {
    address: toBase58(address),
    nonce: toHex0x(deployment.deploymentNonce),
    contractHash: toBase58(deployment.contractHash),
  };
  if (
    step.address !== toBase58(address) ||
    step.contractHash !== toBase58(deployment.contractHash)
  )
    throw new Error("Restore the original deployment key and artifacts.");
  const network = client.discovery.network.networkHash;
  function remember(height: bigint) {
    if (step.blockHeight && BigInt(step.blockHeight) !== height)
      throw new Error("Conflicting deployment heights.");
    if (!step.blockHeight) {
      step.blockHeight = height.toString();
      persist(step);
    }
  }
  function finish(receipt: TransactionReceipt) {
    remember(receipt.blockHeight);
    if ("result" in receipt.execution) {
      if (receipt.execution.result === "return") return step;
      step.failed = true;
      persist(step);
    }
    throw new Error("Check the deployment receipt before continuing.");
  }
  if (saved) {
    const result = await client.getContractDeployment({ address });
    if (result.deployment) {
      if (toBase58(result.deployment.hash) !== step.contractHash)
        throw new Error("Unexpected code at the saved deployment address.");
      return step;
    }
    if (step.failed)
      throw new Error(
        "Deployment failed. Inspect the saved pair before replacement.",
      );
    if (!step.hash || !step.raw)
      throw new Error("Incomplete deployment evidence.");
    const transactionHash = hashFromBase58(step.hash);
    const receipt = await client.getTransactionReceipt({ transactionHash });
    if (receipt) return finish(receipt);
    const status = await client.getTransactionStatus({ transactionHash });
    if ("status" in status && status.status === "committed")
      remember(status.blockHeight);
    if (!("status" in status) || step.blockHeight)
      throw new Error("Waiting for committed deployment.");
    const expiry = deserializeSignedTransaction(fromHex0x(step.raw)).tx
      .uniquifier.block_expiry_height;
    if (result.stateBlockHeight > expiry) {
      // Only a current absence proof permits signing again at the same address.
      delete step.raw;
    } else if (status.status !== "unknown" && !resendable(status)) {
      throw new Error("Deployment is still unresolved.");
    }
  }
  if (!step.raw) {
    const wallet = createWalletClient({ client, account });
    const tx = await wallet.prepareDeployment(deployment, {
      amount: 250_000_000n,
      gasLimit: gasAmount(credits ? 35_000_000n : 10_000_000n),
      initializer: credits
        ? PayMVC.v0_1.initialize.invocation(address, gasAmount(25_000_000n), {
            credits: addressFromBase58(credits),
          })
        : undefined,
    });
    const bytes = serializeSignedTransaction(await wallet.signTransaction(tx));
    step.raw = toHex0x(bytes);
    step.hash = toBase58(
      createSubmissionEvidence(bytes, network).transactionHash,
    );
    persist(step);
  }
  const signedTransaction = fromHex0x(step.raw);
  const evidence = createSubmissionEvidence(signedTransaction, network);
  if (toBase58(evidence.transactionHash) !== step.hash)
    throw new Error("Invalid deployment evidence.");
  assertTransactionAdmission(
    await client.sendTransaction({ signedTransaction }),
    evidence,
  );
  const receipt = await client.waitForTransactionReceipt(
    evidence.transactionHash,
    {
      expectedNetworkHash: network,
      timeoutMs: 60_000,
      onStatus(status) {
        if ("status" in status && status.status === "committed")
          remember(status.blockHeight);
      },
    },
  );
  return finish(receipt);
}
