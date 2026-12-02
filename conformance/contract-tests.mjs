import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Checks each implementation's `contractTests` against the cases in docs/testing.md
// and the tests that its test files define.

/** The case IDs in docs/testing.md, for example "C01". */
export function caseIds(testingDoc) {
  return [...testingDoc.matchAll(/^- \*\*(C\d{2})\*\* /gm)].map((m) => m[1]);
}

// A test is a function marked with the language's test attribute. Attributes and
// comments between the marker and the function are allowed. Thruput generates its
// contract tests from `scenario!(name)`.
const patterns = {
  sol: [/\bfunction\s+(test\w*)\s*\(/g],
  rs: [
    /#\[test\]\s*(?:(?:#\[[^\]]*\]|\/\/[^\n]*)\s*)*(?:pub\s+)?fn\s+(\w+)/g,
    /^scenario!\((\w+)\);/gm,
  ],
  move: [
    /#\[test(?:\]|[,(][^\]]*\])\s*(?:(?:#\[[^\]]*\]|\/\/[^\n]*)\s*)*(?:public\s+)?fun\s+(\w+)/g,
  ],
};

/** The test names that a source file defines. */
export function testNames(path, source) {
  const extension = path.split(".").pop();
  const rules = patterns[extension];
  if (!rules)
    throw new Error(`${path}: no test parser for .${extension} files`);
  return new Set(
    rules.flatMap((rule) => [...source.matchAll(rule)].map((m) => m[1])),
  );
}

/** Problems with one implementation's `contractTests`, as messages. */
export async function checkContractTests(name, folder, manifest, cases) {
  const spec = manifest.contractTests;
  if (!spec) return [`${name}/implementation.json has no contractTests`];
  const problems = [];
  const defined = new Set();
  for (const file of spec.files) {
    const source = await readFile(join(folder, file), "utf8").catch(
      () => undefined,
    );
    if (source === undefined) {
      problems.push(`${name}/${file} is listed in contractTests but missing`);
      continue;
    }
    const found = testNames(file, source);
    // Fail closed: a file that the parser reads as empty is a parser gap.
    if (!found.size) problems.push(`${name}/${file} defines no tests`);
    for (const test of found) defined.add(test);
  }
  for (const id of cases)
    if (!(id in spec.cases))
      problems.push(`${name} does not map or exclude ${id}`);
  for (const id of Object.keys(spec.cases))
    if (!cases.includes(id))
      problems.push(`${name} maps ${id}, which docs/testing.md does not list`);
  const used = new Set(Object.keys(spec.native));
  for (const [id, entry] of Object.entries(spec.cases))
    if (Array.isArray(entry)) for (const test of entry) used.add(test);
  for (const test of used)
    if (!defined.has(test))
      problems.push(
        `${name} names ${test}, which its test files do not define`,
      );
  for (const test of defined)
    if (!used.has(test))
      problems.push(
        `${name} defines ${test}, which no case or native entry lists`,
      );
  for (const test of Object.keys(spec.native))
    if (
      Object.values(spec.cases).some(
        (entry) => Array.isArray(entry) && entry.includes(test),
      )
    )
      problems.push(`${name} lists ${test} as both a case and native`);
  return problems;
}
