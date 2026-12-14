import { targets } from "../targets.ts";

export function checkInventory(folders) {
  const expected = new Set(
    targets.map(({ path }) => `implementations/${path}`),
  );
  const errors = [];
  for (const folder of folders) {
    if (!expected.delete(folder))
      errors.push(`Unexpected implementation: ${folder}`);
  }
  for (const folder of expected)
    errors.push(`Missing implementation: ${folder}`);
  return errors;
}

export function checkFiles(target, files, required = true) {
  const expected = new Set(
    target.destinations.map(({ network }) => `${network}.json`),
  );
  const errors = [];
  for (const name of files) {
    if (name.endsWith(".json") && !expected.delete(name))
      errors.push(`Unexpected evidence: ${name}`);
  }
  if (required)
    for (const name of expected) errors.push(`Missing evidence: ${name}`);
  return errors;
}

export function checkIdentity(manifest, destination, deployment, evidence) {
  const errors = [];
  if (
    manifest.id === "ethereum-foundry" &&
    deployment.chainId !== destination.chainId
  )
    errors.push("Wrong deployment chain ID");
  if (
    deployment.network !== undefined &&
    deployment.network !== destination.network
  )
    errors.push("Wrong deployment network");
  if (evidence.specVersion !== manifest.specVersion)
    errors.push("Wrong spec version");
  if (evidence.implementation !== manifest.id)
    errors.push("Wrong implementation");
  if (evidence.network !== destination.network) errors.push("Wrong network");
  const fields = {
    "ethereum-foundry": { paymvc: "address", token: "token" },
    "aptos-move": { package: "package", metadata: "metadata" },
    "sui-move": { package: "package", app: "app" },
    "solana-anchor": { program: "program" },
    "solana-pinocchio": { program: "program" },
    "stellar-soroban": { contract: "contract", token: "token" },
    "thruput-rust": { paymvc: "address", credits: "credits" },
  }[manifest.id];
  if (!fields) throw new Error(`Unknown implementation ${manifest.id}`);
  for (const [field, key] of Object.entries(fields)) {
    if (!deployment[key] || evidence.deployment[field] !== deployment[key])
      errors.push(`Wrong deployment: ${field}`);
  }
  return errors;
}
