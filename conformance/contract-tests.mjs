import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";

// Checks each implementation's `contractTests` against the cases in docs/testing.md
// and the tests that its test files define.

/** The case IDs in docs/testing.md, for example "C01". */
export function caseIds(testingDoc) {
  return [...testingDoc.matchAll(/^- \*\*(C\d{2})\*\* /gm)].map((m) => m[1]);
}

// A test is a function marked with the language's test attribute. Attributes and
// comments between the marker and the function are allowed. Thruput generates its
// contract tests from `scenario!(name)`.
const attributes = String.raw`(?:(?:#\[[^\n]*\]|\/\/[^\n]*)\s*)*`;
const patterns = {
  sol: [/\bfunction\s+((?:test|invariant|statefulFuzz)\w*)\s*\(/g],
  rs: [
    new RegExp(
      String.raw`#\[(?:\w+::)?test\]\s*${attributes}(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)`,
      "g",
    ),
    /^scenario!\((\w+)\);/gm,
  ],
  move: [
    new RegExp(
      String.raw`#\[(?:random_)?test(?:\]|[,(][^\n]*\])\s*${attributes}(?:public\s+)?(?:entry\s+)?fun\s+(\w+)`,
      "g",
    ),
  ],
};

// A loose test marker in each language. A file with more markers than parsed tests
// holds a test that the parser cannot read, and a file with markers that
// `files` does not list holds tests that nothing checks.
const markers = {
  sol: /\bfunction\s+(?:test|invariant|statefulFuzz)\w*\s*\(/g,
  rs: /#\[(?:\w+::)?(?:rs)?test\b(?!_)|^scenario!\(/gm,
  move: /#\[(?:random_)?test\b(?!_)/g,
};
// A `#[test]` inside `macro_rules!` defines no test by itself: each `scenario!` call does.
const macroTests = /#\[test\]\s*(?:#\[[^\n]*\]\s*)*fn\s+\$/g;
const count = (source, rule) => [...source.matchAll(rule)].length;
/** How many tests a source file marks, by the loose markers. */
export function markedTests(path, source) {
  const extension = path.split(".").pop();
  const marked = count(source, markers[extension]);
  return extension === "rs" ? marked - count(source, macroTests) : marked;
}

/** Source files under `folder` that mark tests, as relative paths. */
async function markedFiles(folder) {
  const skip = new Set([
    "node_modules",
    "target",
    "build",
    "lib",
    "out",
    "cache",
    "dist",
    ".local",
  ]);
  const found = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") && entry.name !== ".") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) await walk(path);
      } else {
        const extension = entry.name.split(".").pop();
        if (!(extension in markers)) continue;
        const source = await readFile(path, "utf8");
        if (markedTests(path, source) > 0)
          found.push(relative(folder, path).replaceAll("\\", "/"));
      }
    }
  }
  await walk(folder);
  return found;
}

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
    else if (markedTests(file, source) > found.size)
      problems.push(
        `${name}/${file} marks more tests than the parser reads: name each test plainly`,
      );
    for (const test of found) defined.add(test);
  }
  for (const file of await markedFiles(folder))
    if (!spec.files.includes(file))
      problems.push(
        `${name}/${file} defines tests, but contractTests.files does not list it`,
      );
  for (const id of cases)
    if (!(id in spec.cases))
      problems.push(`${name} does not map or exclude ${id}`);
  for (const id of Object.keys(spec.cases))
    if (!cases.includes(id))
      problems.push(`${name} maps ${id}, which docs/testing.md does not list`);
  const used = new Set(Object.keys(spec.native));
  for (const [id, entry] of Object.entries(spec.cases)) {
    if (Array.isArray(entry)) for (const test of entry) used.add(test);
    else if (typeof entry?.excluded !== "string" || !entry.excluded.trim())
      problems.push(`${name} ${id} is neither a test list nor an exclusion`);
  }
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
