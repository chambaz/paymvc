/**
 * Start a local Thruput node, deploy both contracts to it, and serve the app
 * with the local deployment record.
 *
 *   npm run local
 *
 * The node runs on its own port and data directory, beside any default
 * `thruput node`. Each start makes a new chain with a random network hash, so
 * browser sessions and test state from an earlier chain never match it. The
 * node funds the private local deployer key at genesis. This launcher is not
 * part of the production bundle.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { toBase58 } from "@thruputchain/client";
import { CliError, cliConfig, ensureKey, LOCAL_RPC_URL, thruput } from "./cli";

/** Native tokens for the deployer: both deployments and the browser-test users. */
const DEPLOYER_TOKENS = "1000";
const { env, keyName } = cliConfig("local");
const port = process.env.PAYMVC_DEV_PORT ?? "5190";
/** The node's state. Each start removes it, so every run makes a new chain. */
const dataDir = ".local/local-node";
const networkHash = toBase58(crypto.getRandomValues(new Uint8Array(32)));

const children: ChildProcess[] = [];
/** Each child leads its own process group, so stopping it also stops its workers. */
function start(command: string, args: string[], options = {}) {
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
    ...options,
  });
  children.push(child);
  return child;
}
function stop() {
  for (const child of children)
    if (child.pid && child.exitCode === null && child.signalCode === null)
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* Already stopped. */
      }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

/** True when something already listens on `port`, such as another `npm run local`. */
function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

function runStep(command: string, args: string[], failure: string) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      PAYMVC_DEV_PORT: port,
      LOCAL_NETWORK_HASH: networkHash,
    },
  });
  if (result.status !== 0) throw new Error(failure);
}

try {
  runStep("npm", ["run", "contracts:build"], "Contract build failed.");
  ensureKey(keyName, env);
  const nodePort = Number(new URL(LOCAL_RPC_URL).port);
  // Never remove the state of a node that is still running.
  if (await listening(nodePort))
    throw new Error(
      `Port ${nodePort} is in use. Stop the other local node, then run again.`,
    );
  rmSync(dataDir, { recursive: true, force: true });

  const node = start(
    "thruput",
    [
      "node",
      "--port",
      String(nodePort),
      "--data-dir",
      dataDir,
      "--key",
      keyName,
      "--initial-account-tokens",
      DEPLOYER_TOKENS,
      "--init-network-hash",
      networkHash,
      // Produce blocks on a timer, as a hosted network does. The default
      // instant driver makes a block only after a transaction, so a read
      // at a confirmed receipt's height can wait for the next transaction.
      "--block-driver",
      "interval",
      "--block-interval-ms",
      "250",
      // Only the app's development server may call the node from a browser.
      "--allow-origin",
      `http://127.0.0.1:${port}`,
      "--json",
      "--non-interactive",
    ],
    { env, stdio: ["ignore", "pipe", "inherit"] },
  );
  // `thruput node --json` prints one readiness result on stdout.
  await new Promise<void>((resolve, reject) => {
    const lines = createInterface({ input: node.stdout! });
    node.on("error", reject);
    node.on("exit", () =>
      reject(new Error("The local Thruput node stopped before it was ready.")),
    );
    lines.on("line", (line) => {
      let result;
      try {
        result = JSON.parse(line);
      } catch {
        return;
      }
      if (result.ok) {
        console.log("Local node:", result.data.rpcUrl);
        resolve();
      } else reject(new Error(`thruput node failed: ${line}`));
    });
  });
  node.on("exit", stop);

  // Keep the local faucet CLI profile pinned to this run's genesis.
  try {
    thruput(["config", "rm", "local", "--global", "--yes"], env);
  } catch (error) {
    if (!(
      error instanceof CliError && error.code === "profile_not_found_in_scope"
    ))
      throw error;
  }
  thruput(
    [
      "config",
      "new",
      "local",
      "--network",
      "local",
      "--rpc-url",
      LOCAL_RPC_URL,
      "--network-hash",
      networkHash,
      "--default-key",
      keyName,
      "--global",
    ],
    env,
  );

  runStep(
    process.execPath,
    ["--import", "tsx", "scripts/deploy.ts", "--local"],
    "Local deployment failed.",
  );

  const frontend = start("npm", ["run", "dev"], {
    env: {
      ...process.env,
      PAYMVC_DEV_PORT: port,
      VITE_DEPLOYMENT_URL: "/local.json",
    },
  });
  frontend.on("exit", stop);
} catch (error) {
  stop();
  throw error;
}
