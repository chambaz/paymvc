import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  caseIds,
  checkContractTests,
  markedTests,
  testNames,
} from "./contract-tests.mjs";

test("reads the case IDs from the testing doc", () => {
  const doc = "- **C01** One.\n- **C02** Two.\nText **C03** inline.\n";
  assert.deepEqual(caseIds(doc), ["C01", "C02"]);
});

test("reads test names in each language", () => {
  assert.deepEqual(
    testNames(
      "a.sol",
      "function testOne() public {}\nfunction helper() {}\nfunction testTwo(uint256 x) {}",
    ),
    new Set(["testOne", "testTwo"]),
  );
  assert.deepEqual(
    testNames(
      "a.rs",
      '#[test]\nfn one() {}\n#[test]\n#[ignore = "slow"]\n// note\nfn two() {}\nfn helper() {}\nscenario!(three);\n#[test]\nfn $name() {}',
    ),
    new Set(["one", "two", "three"]),
  );
  assert.deepEqual(
    testNames(
      "a.move",
      "#[test_only]\nfun helper() {}\n#[test]\nfun one() {}\n#[test(a = @0xa)]\n#[expected_failure(abort_code = 1, location = x::y)]\n/// doc\nfun two() {}\n#[test, expected_failure(abort_code = 2)]\n    fun three() {}",
    ),
    new Set(["one", "two", "three"]),
  );
  assert.deepEqual(
    testNames(
      "a.rs",
      '#[tokio::test]\npub(crate) async fn one() {}\n#[test]\n#[ignore = "see [x]"]\nunsafe fn two() {}',
    ),
    new Set(["one", "two"]),
  );
  assert.deepEqual(
    testNames("a.sol", "function invariant_supply() public {}"),
    new Set(["invariant_supply"]),
  );
  assert.throws(() => testNames("a.py", ""), /no test parser/);
});

test("counts the tests that a file marks, without macro templates", () => {
  const source =
    "macro_rules! scenario {\n  ($n:ident) => {\n    #[test]\n    fn $n() {}\n  };\n}\nscenario!(one);\n#[test]\nfn two() {}";
  assert.equal(markedTests("a.rs", source), 2);
  assert.equal(testNames("a.rs", source).size, 2);
});

async function folder(source) {
  const dir = await mkdtemp(join(tmpdir(), "paymvc-cases-"));
  await writeFile(join(dir, "t.sol"), source);
  return dir;
}

test("accepts a complete mapping", async () => {
  const dir = await folder("function testA() {}\nfunction testB() {}");
  const manifest = {
    contractTests: {
      files: ["t.sol"],
      cases: {
        C01: ["testA"],
        C02: { excluded: "The caller cannot be forged." },
      },
      native: { testB: "A platform difference." },
    },
  };
  assert.deepEqual(
    await checkContractTests("x", dir, manifest, ["C01", "C02"]),
    [],
  );
});

test("reports a missing case, an unknown test, and an unmapped test", async () => {
  const dir = await folder("function testA() {}\nfunction testExtra() {}");
  const manifest = {
    contractTests: {
      files: ["t.sol"],
      cases: { C01: ["testA", "testGone"], C09: ["testA"] },
      native: {},
    },
  };
  assert.deepEqual(
    await checkContractTests("x", dir, manifest, ["C01", "C02"]),
    [
      "x does not map or exclude C02",
      "x maps C09, which docs/testing.md does not list",
      "x names testGone, which its test files do not define",
      "x defines testExtra, which no case or native entry lists",
    ],
  );
});

test("reports a test the parser cannot read, an unlisted file, and a bad exclusion", async () => {
  const dir = await folder("function testA() {}");
  await writeFile(join(dir, "u.rs"), "#[rstest]\nfn hidden() {}");
  await writeFile(join(dir, "other.sol"), "function testB() {}");
  const manifest = {
    contractTests: {
      files: ["t.sol", "u.rs"],
      cases: { C01: ["testA"], C02: { excluded: " " } },
      native: {},
    },
  };
  assert.deepEqual(
    await checkContractTests("x", dir, manifest, ["C01", "C02"]),
    [
      "x/u.rs defines no tests",
      "x/other.sol defines tests, but contractTests.files does not list it",
      "x C02 is neither a test list nor an exclusion",
    ],
  );
});

test("reports a file with no tests and a missing file", async () => {
  const dir = await folder("contract Empty {}");
  const manifest = {
    contractTests: { files: ["t.sol", "gone.sol"], cases: {}, native: {} },
  };
  assert.deepEqual(await checkContractTests("x", dir, manifest, []), [
    "x/t.sol defines no tests",
    "x/gone.sol is listed in contractTests but missing",
  ]);
});
