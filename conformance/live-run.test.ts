import { mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { beginRun } from "./live-run";

it("resumes only interrupted runs of the same deployment and revision", () => {
  const root = mkdtempSync(join(tmpdir(), "paymvc-run-"));
  let revision = "first";
  const run = (id?: string, target = "a") =>
    beginRun(target, id, root, () => ({ revision, dirty: false }));
  try {
    const interrupted = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import {beginRun} from "./conformance/live-run.ts";
         beginRun("a", undefined, process.argv[1], () => ({revision: "first", dirty: false}));`,
        root,
      ],
      { encoding: "utf8" },
    )
      .trim()
      .split(" ")
      .at(-1)!;
    expect(() => run(interrupted, "b")).toThrow(/deployment/);
    revision = "other";
    expect(() => run(interrupted)).toThrow(/revision/);
    revision = "first";
    run(interrupted).finish();
    expect(() => run(interrupted)).toThrow(/revision/);
    const first = run();
    const id = basename(first.dir);
    expect(() => run(id)).toThrow(/lock/);
    revision = "second";
    expect(() => run(id)).toThrow();
    expect(() => first.finish()).toThrow();
    revision = "first";
    first.finish();
    expect(() => run(id)).toThrow();
    const second = run();
    expect(second.dir).not.toEqual(first.dir);
    second.finish();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
