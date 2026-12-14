// Deploys PayMVC with the Stellar CLI, then verifies it and writes the public record.
//
//   stellar contract upload --wasm demo_credits.wasm   (credits code)
//   stellar contract upload --wasm paymvc.wasm         (app code)
//   stellar contract deploy --wasm-hash <app> --salt <salt> -- --token_wasm <credits>
//
// The app constructor deploys the credits contract with the app as its only minter.
// Re-running is safe: an upload of existing code is a no-op, and the salt fixes the
// contract ID, so a confirmed deployment is found instead of deployed twice.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { Contract, Networks } from "@stellar/stellar-sdk";
import { parseDeployment, server, type Deployment } from "../src/chain/config";
import {
  fundingBudget,
  readApp,
  verifyDeployment,
} from "../src/chain/payments";

const local = process.env.LOCAL === "1";
// RPC_URL selects the endpoint this script uses. It can hold a provider key, so the
// public record always gets the network's public URL.
const publicRpcUrl = local
  ? "http://127.0.0.1:8000/rpc"
  : "https://soroban-testnet.stellar.org";
const c: Deployment = {
  network: local ? "localnet" : "testnet",
  passphrase: local ? Networks.STANDALONE : Networks.TESTNET,
  rpcUrl: local ? publicRpcUrl : (process.env.RPC_URL ?? publicRpcUrl),
  horizonUrl: local
    ? "http://127.0.0.1:8000"
    : "https://horizon-testnet.stellar.org",
  faucetUrl: local
    ? "http://127.0.0.1:8000/friendbot"
    : "https://friendbot.stellar.org",
  contract: "",
  token: "",
  codeHash: "",
  tokenHash: "",
};
// Private CLI configuration: the deployer key and the deployment salts.
const directory = `.local/cli-${c.network}`;

// The CLI reads the network from the environment, never from arguments, which other
// local users can read. RPC_URL can hold a provider key.
const stellar = (...args: string[]) =>
  execFileSync("stellar", ["--config-dir", directory, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      STELLAR_RPC_URL: c.rpcUrl,
      STELLAR_NETWORK_PASSPHRASE: c.passphrase,
    },
  }).trim();
const source = ["--source-account", "deployer"];

async function deploy() {
  const output = local ? "public/local.json" : "public/deployment.json";
  const replace = process.argv.includes("--replace");
  const app = "target/wasm32v1-none/release/paymvc.wasm";
  const token = "target/wasm32v1-none/release/demo_credits.wasm";
  const digest = async (path: string) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  c.codeHash = await digest(app);
  c.tokenHash = await digest(token);
  if ((await server(c).getNetwork()).passphrase !== c.passphrase)
    throw new Error("Wrong deployment network.");

  // A checkout with no private CLI state must still recognize the public app.
  let previous = "initial";
  if (!local && existsSync(output)) {
    const saved = parseDeployment(JSON.parse(await readFile(output, "utf8")));
    if (saved.network !== c.network)
      throw new Error("Wrong deployment record.");
    previous = saved.contract;
    if (!replace) {
      await verifyDeployment({ ...saved, rpcUrl: c.rpcUrl });
      if (saved.codeHash !== c.codeHash || saved.tokenHash !== c.tokenHash) {
        console.error(
          "Local WASM differs from the verified deployment. Use --replace to deploy new contracts.",
        );
        process.exitCode = 1;
        return;
      }
      console.log(`Verified existing deployment: ${saved.contract}`);
      return;
    }
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // 1. The deployer account. Friendbot funds it on test networks.
  if (!existsSync(`${directory}/identity/deployer.toml`))
    stellar("keys", "generate", "deployer");
  const deployer = stellar("keys", "address", "deployer");
  console.log(`Deployer: ${deployer}`);
  const required = 100n * 10_000_000n; // 100 XLM covers both uploads and the deploy.
  // The RPC reads the account entry directly, as the app does.
  const balance = async () => (await fundingBudget(c, deployer)).balance;
  if ((await balance()) < required) {
    try {
      stellar("keys", "fund", "deployer");
    } catch {
      throw new Error(
        `Fund ${deployer} with at least 100 XLM through ${c.faucetUrl}, then retry.`,
      );
    }
    // The RPC shows the funding once the ledger with Friendbot's payment closes.
    const deadline = Date.now() + 30_000;
    while ((await balance()) < required) {
      if (Date.now() > deadline)
        throw new Error(`Fund ${deployer} with at least 100 XLM, then retry.`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  // 2. Upload both contracts' code. Each upload returns the code hash.
  const upload = (path: string, expected: string) => {
    const hash = stellar(
      "contract",
      "upload",
      "--wasm",
      path,
      "--optimize=false",
      ...source,
    );
    if (hash !== expected)
      throw new Error(`Uploaded code hash differs: ${path}`);
  };
  upload(token, c.tokenHash);
  upload(app, c.codeHash);

  // 3. A replacement retry uses the same salt until the public record changes.
  const saltPath = `${directory}/${c.codeHash}-${c.tokenHash}${previous === "initial" ? "" : `-${previous}`}.salt`;
  if (!existsSync(saltPath))
    await writeFile(saltPath, randomBytes(32).toString("hex"), {
      mode: 0o600,
      flag: "wx",
    });
  const salt = await readFile(saltPath, "utf8");
  c.contract = stellar("contract", "id", "wasm", "--salt", salt, ...source);
  const existing = await server(c).getLedgerEntries(
    new Contract(c.contract).getFootprint(),
  );
  if (!existing.entries.length) {
    const deployed = stellar(
      "contract",
      "deploy",
      "--wasm-hash",
      c.codeHash,
      "--salt",
      salt,
      ...source,
      "--",
      "--token_wasm",
      c.tokenHash,
    );
    if (deployed !== c.contract) throw new Error("Unexpected contract ID.");
  }

  // 4. Verify network, code hashes, token address, and zero decimals, then publish.
  c.token = await readApp<string>(c, deployer, "token");
  await verifyDeployment(c);
  await writeFile(
    `${output}.tmp`,
    JSON.stringify(parseDeployment({ ...c, rpcUrl: publicRpcUrl }), null, 2) +
      "\n",
  );
  await rename(`${output}.tmp`, output);
  console.log(`Deployment verified and saved to ${output}: ${c.contract}`);
}

await deploy().catch((error) => {
  // Provider errors and CLI diagnostics can include the private RPC URL.
  console.error(
    !local && process.env.RPC_URL
      ? "Stellar deployment failed. Check the private RPC and deployment record."
      : error.message,
  );
  process.exitCode = 1;
});
