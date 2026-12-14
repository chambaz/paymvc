// Publish the immutable package to a new code object with the Aptos CLI, then verify
// it and write the public deployment record. A rerun verifies the recorded deployment;
// --replace publishes a new one.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import {
  Account,
  Ed25519PrivateKey,
  Hex,
  type UserTransactionResponse,
} from "@aptos-labs/ts-sdk";
import {
  latestLedger,
  normalizeAddress,
  parseDeployment,
  server,
} from "../src/chain/config";
import { moduleHash, verifyDeployment, view } from "../src/chain/payments";

const local = process.env.LOCAL === "1";
const network = local ? ("localnet" as const) : ("testnet" as const);
// RPC_URL selects the endpoint this script uses. It can hold a provider key, so the
// public record always gets the network's public URL.
const publicRpcUrl = local
  ? "http://127.0.0.1:8180/v1"
  : "https://api.testnet.aptoslabs.com/v1";
const rpcUrl = local ? publicRpcUrl : (process.env.RPC_URL ?? publicRpcUrl);
const endpoint = { rpcUrl, network };
const client = server(endpoint);
// Provider errors can include a private URL. Report the failed step only.
async function rpc<T>(request: Promise<T>, step: string) {
  try {
    return await request;
  } catch {
    throw new Error(
      `Could not ${step}. Check the Aptos endpoint and deployment.`,
    );
  }
}
const ledger = await rpc(latestLedger(endpoint), "verify the network");
const chainId = local ? ledger.chain_id : 2;
if (ledger.chain_id !== chainId)
  throw new Error("Expected Aptos Testnet (chain ID 2).");
// Publishing used 77,093 gas units (about 0.077 APT at 100 octas per unit). Keep a margin.
const REQUIRED_OCTAS = 10_000_000n;

mkdirSync(".local", { recursive: true, mode: 0o700 });
const keyFile = `.local/${network === "localnet" ? "local" : "testnet"}-deployer.json`;
if (!existsSync(keyFile)) {
  const key = Account.generate({ legacy: true });
  writeFileSync(
    keyFile,
    JSON.stringify({
      network,
      address: key.accountAddress.toStringLong(),
      privateKey: key.privateKey.toString(),
    }),
    { mode: 0o600, flag: "wx" },
  );
}
const wallet = JSON.parse(readFileSync(keyFile, "utf8"));
const privateKey = new Ed25519PrivateKey(wallet.privateKey);
const deployer = Account.fromPrivateKey({ privateKey, legacy: true });
const owner = deployer.accountAddress.toStringLong();
if (wallet.network !== network || owner !== wallet.address)
  throw new Error("Deployment wallet does not match this network.");
console.log(`${network} deployment address: ${owner}`);

const record = local ? "public/local.json" : "public/deployment.json";
const journal = ".local/testnet-publication.json";
const recorded =
  !local && existsSync(record)
    ? parseDeployment(JSON.parse(readFileSync(record, "utf8")))
    : null;
if (recorded && (recorded.network !== network || recorded.chainId !== chainId))
  throw new Error("The deployment record belongs to another network.");
const previous = recorded?.publishHash ?? null;

type Publication = {
  owner: string;
  previous: string | null;
  sequence: string;
  hash?: string;
};

function savePublication(pending: Publication) {
  if (local) return;
  const path = pending.hash ? `${journal}.tmp` : journal;
  writeFileSync(path, JSON.stringify(pending), { flag: "wx", mode: 0o600 });
  if (pending.hash) renameSync(path, journal);
}

/** The deployer's successful code-object publication with this hash. */
async function publication(hash: string) {
  const found = await client.waitForTransaction({
    transactionHash: hash,
    options: { timeoutSecs: 30, checkSuccess: false },
  });
  if (
    found.type !== "user_transaction" ||
    !found.success ||
    normalizeAddress(found.sender) !== owner ||
    !("function" in found.payload) ||
    found.payload.function !== "0x1::object_code_deployment::publish"
  )
    throw new Error(`${hash} is not a code-object publication by ${owner}.`);
  return found;
}

// A public deployment is the app's identity: wallets, the directory, and evidence refer
// to it. So a rerun verifies the recorded deployment, and only --replace publishes anew.
// The local node starts empty on every run, so its record never carries over.
let published: UserTransactionResponse | undefined;
const resuming = !local && existsSync(journal);
if (resuming) {
  const pending: Publication = JSON.parse(readFileSync(journal, "utf8"));
  if (pending.owner !== owner)
    throw new Error("The pending publication belongs to another deployer.");
  let hash = pending.hash;
  if (!hash) {
    const [tx] = await rpc(
      client.getAccountTransactions({
        accountAddress: owner,
        options: { offset: BigInt(pending.sequence), limit: 1 },
      }),
      "look up the pending publication",
    );
    if (
      tx?.type !== "user_transaction" ||
      tx.sequence_number !== pending.sequence
    )
      throw new Error(
        "Publication outcome unknown. Check the deployer history before retrying.",
      );
    hash = tx.hash;
  }
  published = await rpc(publication(hash), "verify the pending publication");
  if (
    published.sequence_number !== pending.sequence ||
    (previous !== pending.previous && previous !== published.hash)
  )
    throw new Error(
      "The pending publication does not match the deployment record.",
    );
} else if (previous && !process.argv.includes("--replace")) {
  published = await publication(previous).catch(() => {
    throw new Error(
      `Could not verify the deployment in ${record}. Nothing was published. Rerun with --replace to publish a new deployment.`,
    );
  });
}
if (!published) {
  const balance = BigInt(
    await rpc(
      client.getBalance({
        accountAddress: owner,
        asset: "0x1::aptos_coin::AptosCoin",
      }),
      "read the deployer balance",
    ),
  );
  if (balance < REQUIRED_OCTAS) {
    const needed = REQUIRED_OCTAS - balance;
    console.error(
      `Fund ${owner} with at least ${needed} octas (1 APT = 100000000 octas), then rerun.`,
    );
    process.exit(1);
  }
  const pending: Publication = {
    owner,
    previous,
    sequence: (
      await rpc(
        client.getAccountInfo({ accountAddress: owner }),
        "read the deployment sequence",
      )
    ).sequence_number,
  };
  // The CLI reads the key and the endpoint from a private temporary profile, never
  // from arguments, which other local users can read. The endpoint can hold a key.
  const dir = resolve(mkdtempSync(".local/publish-"));
  try {
    mkdirSync(`${dir}/.aptos`, { mode: 0o700 });
    writeFileSync(
      `${dir}/.aptos/config.yaml`,
      [
        "---",
        "profiles:",
        "  publish:",
        "    network: Custom",
        `    private_key: "${privateKey.toAIP80String()}"`,
        `    public_key: "ed25519-pub-${deployer.publicKey.toString()}"`,
        `    account: ${owner.slice(2)}`,
        `    rest_url: ${JSON.stringify(rpcUrl.replace(/\/v1\/?$/, ""))}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    );
    // deploy-object publishes into a new object whose address derives from the
    // deployer and its sequence number, and compiles `paymvc` for that address.
    savePublication(pending);
    const output = execFileSync(
      "aptos",
      [
        "move",
        "deploy-object",
        "--package-dir",
        resolve("contracts"),
        "--address-name",
        "paymvc",
        "--profile",
        "publish",
        "--assume-yes",
      ],
      { stdio: ["ignore", "pipe", "pipe"], cwd: dir, encoding: "utf8" },
    );
    // The CLI prints its result as JSON after any build output.
    const result = JSON.parse(output.slice(output.indexOf("{\n"))) as {
      Result: { transaction_hash: string };
    };
    const hash = result.Result.transaction_hash;
    savePublication({ ...pending, hash });
    published = await publication(hash);
    if (published.sequence_number !== pending.sequence)
      throw new Error("The publication sequence changed.");
  } catch {
    throw new Error(
      "Publication outcome unknown. Check the deployer's transactions before retrying.",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const pkg = objectAddress(published);

/** The code object that a publication created, from its `Publish` event. */
function objectAddress(transaction: UserTransactionResponse) {
  const event = transaction.events.find(
    (e) => e.type === "0x1::object_code_deployment::Publish",
  );
  if (!event) throw new Error("Publish event not found.");
  return normalizeAddress(event.data.object_address);
}

const hash = async (moduleName: string) =>
  moduleHash(
    (
      await rpc(
        client.getAccountModule({ accountAddress: pkg, moduleName }),
        `read the ${moduleName} module`,
      )
    ).bytecode,
  );
// Tie the published bytecode to this source: compile it for the code object's address
// and compare each module with the chain.
execFileSync(
  "aptos",
  [
    "move",
    "compile",
    "--package-dir",
    "contracts",
    "--named-addresses",
    `paymvc=${pkg}`,
  ],
  { stdio: "inherit" },
);
for (const name of ["credits", "paymvc"]) {
  const built = await moduleHash(
    Hex.fromHexInput(
      readFileSync(`contracts/build/paymvc/bytecode_modules/${name}.mv`),
    ).toString(),
  );
  if (built !== (await hash(name)))
    throw new Error(
      `The published ${name} module does not match this source. Rerun with --replace to publish a new deployment.`,
    );
}
const base = {
  network,
  rpcUrl,
  chainId,
  package: pkg,
  modules: { credits: await hash("credits"), paymvc: await hash("paymvc") },
  publishHash: published.hash,
  faucetUrl: local
    ? "http://127.0.0.1:8181"
    : "https://aptos.dev/network/faucet",
};
const asset = (await rpc(
  view({ ...base, metadata: pkg }, "credits::metadata"),
  "read credit metadata",
)) as {
  inner: string;
};
const config = parseDeployment({
  ...base,
  metadata: normalizeAddress(asset.inner),
});
await rpc(verifyDeployment(config), "verify the published package");
if (
  (await rpc(latestLedger(endpoint), "verify the network")).chain_id !== chainId
)
  throw new Error("Aptos chain ID changed. Deployment record not written.");
mkdirSync("public", { recursive: true });
writeFileSync(
  `${record}.tmp`,
  JSON.stringify({ ...config, rpcUrl: publicRpcUrl }, null, 2) + "\n",
);
renameSync(`${record}.tmp`, record);
if (!local && (resuming || published.hash !== previous)) rmSync(journal);
console.log(
  `Verified immutable package ${pkg}; publish transaction ${published.hash}`,
);
