import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkProof } from "./proof.mjs";
import { validateEvidence } from "./validate.ts";

function fixture(path) {
  const evidence = JSON.parse(
    readFileSync(new URL(`../implementations/${path}.json`, import.meta.url)),
  );
  const { network, deployment } = evidence;
  return { ...evidence, chain: { ...evidence.chain, network, deployment } };
}

test("a browser result cannot replace a chain run", () => {
  const evidence = fixture("ethereum/foundry/evidence/ethereum");
  validateEvidence(evidence);
  for (const chain of evidence.browser)
    assert.throws(() => validateEvidence({ ...evidence, chain }), /viewport/);
});

test("a release run belongs to one network and deployment", () => {
  const ethereum = fixture("ethereum/foundry/evidence/ethereum");
  const base = fixture("ethereum/foundry/evidence/base");
  const { chain } = ethereum;
  const check = (target, run = chain) =>
    checkProof(target, run, chain.revision, new Set());
  assert.equal(check(ethereum), undefined);
  assert.match(check(base), /network/);
  assert.match(check({ ...ethereum, deployment: {} }), /deployment/);
  assert.match(check(ethereum, { ...chain, network: undefined }), /network/);
});

test("hexadecimal transaction identity ignores letter case", () => {
  const ethereum = fixture("ethereum/foundry/evidence/ethereum");
  const { chain } = ethereum;
  chain.transactions[1].hash = chain.transactions[0].hash.toUpperCase();
  assert.match(
    checkProof(ethereum, chain, chain.revision, new Set()),
    /reused/,
  );
});

const evidence = fixture("thruput/rust/evidence/futurenet");
const { chain } = evidence;

test("release proof must describe the specified revision exactly once", () => {
  const seen = new Set();
  assert.match(checkProof(evidence, chain, "another", seen), /revision/);
  assert.equal(checkProof(evidence, chain, chain.revision, seen), undefined);
  assert.match(checkProof(evidence, chain, chain.revision, seen), /reused/);
});

test("a correct balance cannot substitute for complete ordered transaction proof", () => {
  for (const corrupt of [
    (tx) => tx.pop(),
    (tx) => tx.reverse(),
    (tx) => (tx[2].step = ""),
    (tx) => (tx[1].hash = ""),
    (tx) => (tx[4].hash = "1".repeat(32)),
    (tx) => (tx[3].hash = tx[4].hash),
  ]) {
    const run = structuredClone(chain);
    corrupt(run.transactions);
    assert.ok(checkProof(evidence, run, chain.revision, new Set()));
  }
});
