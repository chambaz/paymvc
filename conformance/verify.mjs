import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, relative, resolve } from "node:path";
import { caseIds, checkContractTests } from "./contract-tests.mjs";

import { targets } from "../targets.ts";
import { checkFiles, checkIdentity, checkInventory } from "./inventory.mjs";
import { validateEvidence, validateManifest } from "./validate.ts";
import { checkProof, hashKey } from "./proof.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const read = (path) => readFile(path, "utf8").catch(() => undefined);
const failures = [];
const folders = [];
for (const chain of await readdir(join(root, "implementations"))) {
  for (const entry of await readdir(join(root, "implementations", chain), {
    withFileTypes: true,
  })) {
    if (entry.isDirectory())
      folders.push(`implementations/${chain}/${entry.name}`);
  }
}
failures.push(...checkInventory(folders));
const destinations = targets.flatMap((site) => site.destinations);
for (const field of ["id", "port"]) {
  if (new Set(destinations.map((d) => d[field])).size !== destinations.length)
    failures.push(`Duplicate selector ${field}`);
}
const selected = targets.filter(
  (target) =>
    process.cwd() === root ||
    process.cwd() === join(root, "implementations", target.path),
);
if (!selected.length)
  throw new Error(
    "Run from the repository root or an implementation directory.",
  );

// Each site serves the landing page's Caddy configuration. Only the RPC hosts
// in `connect-src` change.
const withoutRpcHosts = (text) =>
  text?.replace(/connect-src 'self'[^;"]*/, "connect-src 'self'");
const caddyfile = await read(join(root, "web/Caddyfile.template"));
// The RPC origins that the hosted site's deployment records call.
async function rpcOrigins(folder) {
  const records = [
    join(folder, "public/deployment.json"),
    ...(await readdir(join(folder, "deployments")).catch(() => []))
      .filter((file) => file.endsWith(".json"))
      .map((file) => join(folder, "deployments", file)),
  ];
  const origins = [];
  for (const path of records) {
    const text = await read(path);
    const rpcUrl = text === undefined ? undefined : JSON.parse(text).rpcUrl;
    if (typeof rpcUrl === "string") origins.push(new URL(rpcUrl).origin);
  }
  return origins;
}

// Each evidence run records the commit it tested. That commit must be in this
// branch's history, so the evidence describes code that was merged. This needs the
// full history: a shallow clone cannot tell.
const git = (...args) =>
  execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
let history;
try {
  history = git("rev-parse", "--is-shallow-repository") === "false";
} catch {
  history = false;
}
const inHistory = (revision) => {
  try {
    git("merge-base", "--is-ancestor", revision, "HEAD");
    return true;
  } catch {
    return false;
  }
};

const args = process.argv.slice(2);
const revision = args[1];
if (args.length) {
  if (
    process.cwd() !== root ||
    args.length !== 2 ||
    args[0] !== "--release" ||
    !/^[0-9a-f]{40}$/.test(revision) ||
    !inHistory(revision)
  )
    throw new Error(
      "Run node conformance/verify.mjs --release <full tested commit SHA> at the repository root.",
    );
  const exclude = ":(top,exclude)implementations/*/*/evidence/*.json";
  if (
    git("diff", "--name-only", revision, "--", ":/", exclude) ||
    git("status", "--porcelain", "--", ":/", exclude)
  )
    failures.push("Release code differs from the tested revision.");
}
const seen = new Set();
if (revision) {
  if (!history)
    throw new Error("Release verification requires full Git history.");
  const additions = git(
    "log",
    "--no-color",
    "--format=",
    "--no-renames",
    "-U0",
    "-p",
    revision,
    "--",
    "implementations/*/*/evidence/*.json",
  );
  for (const line of additions.split("\n")) {
    if (!line.startsWith("+")) continue;
    for (const [, hash] of line.matchAll(/"hash"\s*:\s*"([^"]+)"/g))
      seen.add(hashKey(hash));
  }
}

// Committed evidence is complete: one chain run and one browser run for each viewport.
function checkEvidence(path, text) {
  const problems = [];
  let evidence;
  try {
    evidence = JSON.parse(text);
  } catch {
    return [`${path} is not valid JSON`];
  }
  for (const field of [
    "specVersion",
    "implementation",
    "network",
    "deployment",
    "chain",
    "browser",
  ])
    if (!(field in evidence)) problems.push(`${path} has no ${field}`);
  const runs = [
    ["chain", evidence.chain],
    ...["desktop", "mobile"].map((viewport) => [
      `${viewport} browser`,
      Array.isArray(evidence.browser)
        ? evidence.browser.find((run) => run.viewport === viewport)
        : undefined,
    ]),
  ];
  for (const [name, run] of runs) {
    if (!run) {
      problems.push(`${path} has no ${name} run`);
      continue;
    }
    const issue = checkProof(evidence, run, revision, seen);
    if (issue) problems.push(`${path} ${name}: ${issue}`);
    // The shared scenario ends at 85 and 115 credits with four activity rows each.
    if (
      run.result === "passed" &&
      (run.balances?.a !== "85" ||
        run.balances?.b !== "115" ||
        run.activity?.a !== 4 ||
        run.activity?.b !== 4 ||
        !run.transactions?.length)
    )
      problems.push(`${path} ${name} run passed without the scenario result`);
    if (!/^[0-9a-f]{40}$/.test(run.revision ?? ""))
      problems.push(`${path} ${name} run has no commit revision`);
    else if (history && !inHistory(run.revision))
      problems.push(
        `${path} ${name} run tested ${run.revision.slice(0, 8)}, which is not in this branch's history`,
      );
  }
  // Evidence is public. It must never hold keys or signed transactions.
  if (
    /"(seed|secret|privateKey|private_key|mnemonic|raw|signature|key)"\s*:/i.test(
      text,
    )
  )
    problems.push(`${path} contains a field that may hold private material`);
  return problems;
}
// Every implementation maps each contract case in docs/testing.md to its tests.
const cases = caseIds(await read(join(root, "docs/testing.md")));
for (const target of selected) {
  const folder = join(root, "implementations", target.path);
  const manifest = JSON.parse(await read(join(folder, "implementation.json")));
  validateManifest(manifest, folder);
  if (manifest.id !== target.path.replace("/", "-"))
    failures.push(`Wrong manifest ID: ${target.path}`);

  const name = relative(root, folder);
  for (const file of ["LICENSE", "NOTICE.md"]) {
    if ((await read(join(folder, file))) !== (await read(join(root, file))))
      failures.push(`${name}/${file} differs from the repository copy`);
  }
  const expectedRecords = new Set(target.destinations.map((d) => d.record));
  if (expectedRecords.size !== target.destinations.length)
    failures.push(`${name}: duplicate deployment record`);
  for (const file of await readdir(join(folder, "deployments")).catch(
    () => [],
  )) {
    if (file.endsWith(".json") && !expectedRecords.has(`deployments/${file}`))
      failures.push(`${name}: unexpected deployment ${file}`);
  }
  if (
    !expectedRecords.has("public/deployment.json") &&
    (await read(join(folder, "public/deployment.json")))
  )
    failures.push(`${name}: unexpected public deployment`);
  failures.push(...(await checkContractTests(name, folder, manifest, cases)));
  if (
    withoutRpcHosts(await read(join(folder, "Caddyfile.template"))) !==
    caddyfile
  )
    failures.push(
      `${name}/Caddyfile.template differs from web/Caddyfile.template outside connect-src`,
    );
  // The browser blocks any RPC host that connect-src does not list.
  const allowed = (
    /connect-src ([^;"]*)/.exec(
      (await read(join(folder, "Caddyfile.template"))) ?? "",
    )?.[1] ?? ""
  ).split(" ");
  for (const origin of await rpcOrigins(folder))
    if (!allowed.includes(origin))
      failures.push(
        `${name}/Caddyfile.template connect-src does not allow ${origin}`,
      );
  const files = await readdir(join(folder, "evidence")).catch(() => []);
  if (manifest.awaitingFirstRun && manifest.status !== "development")
    failures.push(`${name}: only development targets can await a first run`);
  failures.push(
    ...checkFiles(
      target,
      files,
      Boolean(revision) || !manifest.awaitingFirstRun,
    ).map((message) => `${name}: ${message}`),
  );
  for (const destination of target.destinations) {
    const file = `${destination.network}.json`;
    if (!files.includes(file)) continue;
    const path = `${name}/evidence/${file}`;
    const text = await read(join(root, path));
    const evidence = JSON.parse(text);
    validateEvidence(evidence, path);
    const record = JSON.parse(await read(join(folder, destination.record)));
    if (target.service.startsWith("solana-")) {
      const { pda, parseDeployment } = await import(
        pathToFileURL(join(folder, "src/chain/config.ts"))
      );
      if (
        evidence.deployment.mint !==
        (await pda(parseDeployment(record), "mint"))
      )
        failures.push(`${path}: wrong credit mint`);
    }
    failures.push(
      ...checkIdentity(manifest, destination, record, evidence).map(
        (message) => `${path}: ${message}`,
      ),
    );
    failures.push(...checkEvidence(path, text));
    if (evidence.browser?.length !== 2)
      failures.push(`${path}: expected exactly two browser runs`);
    if (
      manifest.status === "conformant" ||
      process.argv.includes("--release")
    ) {
      if (
        [evidence.chain, ...(evidence.browser ?? [])].some(
          (run) => run?.result !== "passed",
        )
      )
        failures.push(`${path}: a required run did not pass`);
    }
  }
}
if (!history)
  failures.push(
    "Evidence revisions need the full git history. In CI, check out with fetch-depth: 0; locally, run git fetch --unshallow.",
  );
if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log(
  "Implementation inventory, contract cases, RPC origins and evidence match.",
);
