/**
 * Start a fresh local Stellar network in Docker, deploy both contracts to it,
 * and serve the app with the local deployment record.
 *
 *   npm run local
 *
 * Each start replaces the container and deploys with a new salt, so the
 * ledger and the contract address are new. Browser sessions and live-test
 * journals, which are keyed by the contract address, never match an earlier
 * run. Stop the command to remove
 * the container. This launcher is not part of the production bundle.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";

const name = "paymvc-stellar";
const image =
  "stellar/quickstart@sha256:91c30991141f6983d151577d3b7cea12eff046b5703520557a8b06aca4db1f0c";
const origin = "http://127.0.0.1:8000";
const port = process.env.PAYMVC_DEV_PORT ?? "5182";
/** Quickstart needs about a minute on a cold start. */
const READY_TIMEOUT_MS = 300_000;

let frontend: ChildProcess | undefined;
let stopped = false;
function stop() {
  if (stopped) return;
  stopped = true;
  if (frontend?.pid && frontend.exitCode === null)
    try {
      process.kill(-frontend.pid, "SIGTERM");
    } catch {
      /* Already stopped. */
    }
  spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    stop();
    process.exit(0);
  });
process.on("exit", stop);

function runStep(command: string, args: string[], failure: string, env = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) throw new Error(failure);
}

async function ok(check: () => Promise<boolean>) {
  try {
    return await check();
  } catch {
    return false;
  }
}

/**
 * Soroban RPC reports healthy before Horizon has ingested a ledger and before
 * Friendbot answers. The deployment needs all three.
 */
async function ready() {
  const rpc = ok(async () => {
    const response = await fetch(`${origin}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
    });
    return (await response.json()).result?.status === "healthy";
  });
  const horizon = ok(async () => {
    const root = await (await fetch(origin)).json();
    return root.history_latest_ledger > 0;
  });
  const friendbot = ok(
    async () => (await fetch(`${origin}/friendbot`)).status < 500,
  );
  return (await Promise.all([rpc, horizon, friendbot])).every(Boolean);
}

try {
  runStep("npm", ["run", "contracts:build"], "Contract build failed.");

  spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
  runStep(
    "docker",
    [
      "run",
      "--detach",
      "--name",
      name,
      "--publish",
      "127.0.0.1:8000:8000",
      image,
      "--local",
      "--enable",
      "rpc,horizon",
    ],
    "Could not start the local Stellar network. Check Docker access and that port 8000 is free.",
  );

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await ready())) {
    if (Date.now() > deadline)
      throw new Error(
        `The local Stellar network was not ready after ${READY_TIMEOUT_MS / 1000} s. See \`docker logs ${name}\`.`,
      );
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  console.log(`Local Stellar network is ready. RPC: ${origin}/rpc`);

  // The deploy script reuses a saved salt to find its own deployment again.
  // On a new ledger, the same salt would give the earlier run's address.
  const cli = ".local/cli-localnet";
  if (existsSync(cli))
    for (const file of readdirSync(cli))
      if (file.endsWith(".salt")) rmSync(`${cli}/${file}`);
  runStep(
    process.execPath,
    ["--import", "tsx", "scripts/deploy.ts"],
    "Local deployment failed.",
    { LOCAL: "1" },
  );

  // Its own process group, so stopping it also stops Vite's workers.
  frontend = spawn(
    "npx",
    ["vite", "--host", "127.0.0.1", "--port", port, "--strictPort"],
    {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, VITE_DEPLOYMENT_URL: "/local.json" },
    },
  );
  frontend.on("exit", () => process.exit());
} catch (error) {
  stop();
  throw error;
}
