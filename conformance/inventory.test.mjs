import assert from "node:assert/strict";
import test from "node:test";
import { targets } from "../targets.ts";
import { checkFiles, checkIdentity, checkInventory } from "./inventory.mjs";

test("the two Solana implementations require separate evidence", () => {
  const folders = targets.map((target) => `implementations/${target.path}`);
  assert.deepEqual(checkInventory(folders), []);
  assert.match(
    checkInventory(folders.filter((f) => !f.endsWith("/pinocchio")))[0],
    /Missing.*pinocchio/,
  );
  const anchor = targets.find((t) => t.service === "solana-anchor");
  const manifest = { id: "solana-anchor", specVersion: "v1" };
  const run = {
    implementation: "solana-pinocchio",
    specVersion: "v1",
    network: "devnet",
    deployment: { program: "other" },
  };
  assert.deepEqual(
    checkIdentity(manifest, anchor.destinations[0], { program: "anchor" }, run),
    ["Wrong implementation", "Wrong deployment: program"],
  );
});

test("Sepolia deployment and evidence cannot be relabeled as Base", () => {
  const base = targets
    .find((t) => t.service === "evm")
    .destinations.find((d) => d.id === "base");
  const manifest = { id: "ethereum-foundry", specVersion: "v1" };
  const evidence = {
    implementation: manifest.id,
    specVersion: "v1",
    network: "base",
    deployment: { paymvc: "app", token: "token" },
  };
  const record = { address: "app", token: "token", chainId: 11155111 };
  assert.deepEqual(checkIdentity(manifest, base, record, evidence), [
    "Wrong deployment chain ID",
  ]);
  assert.deepEqual(
    checkIdentity(manifest, base, { ...record, chainId: 84532 }, evidence),
    [],
  );
});

test("a duplicate EVM file cannot stand in for another network", () => {
  const evm = targets.find((t) => t.service === "evm");
  const files = ["ethereum.json", "base.json", "base.json", "robinhood.json"];
  assert.deepEqual(checkFiles(evm, files), [
    "Unexpected evidence: base.json",
    "Missing evidence: monad.json",
  ]);
});
