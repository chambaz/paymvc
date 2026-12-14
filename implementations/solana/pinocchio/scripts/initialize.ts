import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import {
  getInitializeInstructionAsync,
  PAYMVC_PROGRAM_ADDRESS,
} from "../src/chain/generated";
import { createRpc, parseDeployment, pda } from "../src/chain/config";
import { deploymentTarget } from "./deployment";
import { readMint, verifyDeployment } from "../src/chain/payments";

async function initialize() {
  const local = process.argv.includes("--local");
  const { rpcUrl, publicRpcUrl } = deploymentTarget(
    local,
    process.argv.includes("--replace"),
  );
  const client = createRpc(rpcUrl);
  const config = parseDeployment({
    network: local ? "localnet" : "devnet",
    rpcUrl,
    program: PAYMVC_PROGRAM_ADDRESS,
    genesisHash: await client.getGenesisHash().send(),
    faucetUrl: "https://faucet.solana.com",
    // The deploy script checks that the deployed program hashes like the local build.
    ...(!local && process.env.PROGRAM_HASH
      ? { programHash: process.env.PROGRAM_HASH }
      : {}),
  });
  // The signed transaction, saved before broadcast. It holds no key material.
  const path = `.local/initialize-${config.program}-${config.genesisHash}.json`;
  type Saved = { raw: string; hash: Signature; lastValidBlockHeight: string };
  const mint = await pda(config, "mint");
  let minContextSlot: bigint | undefined;
  if (!(await readMint(config)).exists) {
    let saved: Saved;
    if (existsSync(path)) saved = JSON.parse(readFileSync(path, "utf8"));
    else {
      const deployer = await createKeyPairSignerFromBytes(
        new Uint8Array(
          JSON.parse(readFileSync(".local/deployer.json", "utf8")),
        ),
      );
      const instruction = await getInitializeInstructionAsync({
        payer: deployer,
        mint,
      });
      const { value: lifetime } = await client
        .getLatestBlockhash({ commitment: "confirmed" })
        .send();
      const tx = await signTransactionMessageWithSigners(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) => setTransactionMessageFeePayerSigner(deployer, m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) => appendTransactionMessageInstruction(instruction, m),
        ),
      );
      saved = {
        raw: getBase64EncodedWireTransaction(tx),
        hash: getSignatureFromTransaction(tx),
        lastValidBlockHeight: String(lifetime.lastValidBlockHeight),
      };
      writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
    }
    // Rebroadcast the same bytes until they confirm, fail, or expire.
    for (;;) {
      const [status] = (
        await client
          .getSignatureStatuses([saved.hash], {
            searchTransactionHistory: true,
          })
          .send()
      ).value;
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      ) {
        if (!status.err) {
          minContextSlot = status.slot;
          break;
        }
        rmSync(path);
        throw new Error("Initialization failed on-chain. Rerun to retry.");
      }
      const { blockHeight, absoluteSlot } = await client
        .getEpochInfo({ commitment: "finalized" })
        .send();
      if (blockHeight > BigInt(saved.lastValidBlockHeight)) {
        const final = await client
          .getSignatureStatuses([saved.hash], {
            searchTransactionHistory: true,
          })
          .send();
        if (final.value[0] !== null || final.context.slot < absoluteSlot) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          continue;
        }
        if ((await readMint(config, absoluteSlot)).exists) {
          minContextSlot = absoluteSlot;
          break;
        }
        rmSync(path);
        throw new Error("Initialization expired. Rerun to sign a new one.");
      }
      await client
        .sendTransaction(saved.raw as Base64EncodedWireTransaction, {
          encoding: "base64",
          skipPreflight: true,
          maxRetries: 0n,
        })
        .send()
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  // The same checks as the browser: network, immutable program, and mint settings.
  await verifyDeployment(config, minContextSlot);
  if (existsSync(path)) rmSync(path);
  writeFileSync(
    local ? "public/local.json" : "public/deployment.json",
    JSON.stringify({ ...config, rpcUrl: publicRpcUrl }, null, 2) + "\n",
  );
  console.log(`Initialized ${config.network} mint: ${mint}`);
}
await initialize().catch((error) => {
  if (!process.argv.includes("--local") && process.env.RPC_URL)
    throw new Error(
      "Initialization failed. Check the private RPC and deployment, then rerun.",
    );
  throw error;
});
