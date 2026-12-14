import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  createPubkeyAccount,
  Ed25519Signer,
  fromHex0x,
  toBase58,
} from "@thruputchain/client";
import { connect, parseDeployment } from "../src/chain/config";
import { deployContract } from "../src/chain/deploy";
import { verifyDeployment } from "../src/chain/payments";
import { cliConfig, deployerSeed, ensureKey, LOCAL_RPC_URL } from "./cli";
import { deploymentPlan, type Journal } from "./deployment";
import { save } from "./transfers";

const local = process.argv.includes("--local");
const network = local ? "local" : "futurenet";
const recordPath = local ? "public/local.json" : "public/deployment.json";
const publicUrl = local ? LOCAL_RPC_URL : "https://rpc.thruput.network";
const rpcUrl = local ? LOCAL_RPC_URL : (process.env.RPC_URL ?? publicUrl);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

async function main() {
  const record = existsSync(recordPath)
    ? parseDeployment(read(recordPath))
    : undefined;
  const { dir, env, keyName } = cliConfig(network);
  const path = `${dir}/deployment.json`;
  const saved = existsSync(path) ? read(path) : undefined;
  // Trust the local launcher or an independently supplied Futurenet pin,
  // never the identity reported by a private endpoint.
  const networkHash = local
    ? process.env.LOCAL_NETWORK_HASH
    : (process.env.FUTURENET_NETWORK_HASH ?? record?.networkHash);
  if (!networkHash) throw new Error("Missing network pin.");
  const target = {
    network: local ? ("localnet" as const) : ("futurenet" as const),
    networkHash,
    rpcUrl,
  };
  const journal: Journal | null = deploymentPlan(
    networkHash,
    record,
    saved,
    process.argv.includes("--replace"),
  );
  if (!journal) {
    await verifyDeployment({ ...record!, ...target });
    console.log(
      "Verified the published deployment. Use --replace to deploy a new pair.",
    );
    return;
  }
  const client = await connect(target);
  if (toBase58(client.discovery.network.networkHash) !== networkHash)
    throw new Error("Wrong network.");
  const deployer = ensureKey(keyName, env);
  const account = createPubkeyAccount({
    signer: Ed25519Signer.fromSeed(fromHex0x(deployerSeed(network))),
  });
  if (toBase58(account.address) !== deployer)
    throw new Error("Unexpected deployer.");
  console.log("Deployment wallet:", deployer);
  if (
    !journal.credits &&
    (await client.getBalance({ address: account.address })).rawBalance <
      600_000_000n
  ) {
    console.error("Fund the deployment wallet with at least 60 native tokens.");
    process.exitCode = 1;
    return;
  }
  for (const name of ["credits", "paymvc"] as const) {
    const step = await deployContract(
      client,
      account,
      readFileSync(`target/thruput/${name}.rv32a`),
      journal[name],
      (step) => {
        journal[name] = step;
        save(path, journal);
      },
      name === "paymvc" ? journal.credits!.address : undefined,
    );
    console.log(name, step.address, "transaction:", step.hash);
  }
  const result = parseDeployment({
    ...target,
    rpcUrl: publicUrl,
    address: journal.paymvc!.address,
    contractHash: journal.paymvc!.contractHash,
    credits: journal.credits!.address,
    creditsHash: journal.credits!.contractHash,
    faucetUrl: "https://faucet.thruput.network",
    explorerUrl: "https://explorer.thruput.network",
  });
  await verifyDeployment({ ...result, rpcUrl });
  writeFileSync(`${recordPath}.tmp`, JSON.stringify(result, null, 2) + "\n");
  renameSync(`${recordPath}.tmp`, recordPath);
  save(path, { ...journal, published: true });
  console.log("Verified and wrote", recordPath);
}

// Transport errors can contain private paths, query strings or signed bytes.
await main().catch(() => {
  console.error(
    "Deployment stopped. Check the network pin, public record and private deployment journal. Keep the journal and rerun to reconcile the saved addresses.",
  );
  process.exitCode = 1;
});
