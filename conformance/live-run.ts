import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8" }).trim();

function source() {
  const revision = git("rev-parse", "HEAD");
  const dirty = git(
    "status",
    "--porcelain",
    "--",
    ":/",
    ":(top,exclude)implementations/*/*/evidence/*.json",
  );
  return { revision, dirty: Boolean(dirty) };
}

// Playwright workers inherit the source identity captured before the server starts.
const initial = JSON.stringify(source());
process.env.PAYMVC_TEST_SOURCE ??= initial;

export function verifySource() {
  if (
    initial !== process.env.PAYMVC_TEST_SOURCE ||
    JSON.stringify(source()) !== initial
  )
    throw new Error(
      "The source changed during acceptance. Run the scenario again.",
    );
}

/** Only an explicit resume may reuse wallets. Never store endpoint credentials. */
export function beginRun(
  deployment: string,
  resume = process.env.RESUME_RUN,
  root = ".local/runs",
  readSource = source,
) {
  const id = resume ?? randomUUID();
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    throw new Error("RESUME_RUN must be the ID of an interrupted chain run.");
  const dir = join(root, id);
  const marker = join(dir, "run.json");
  const identity = () =>
    JSON.stringify({
      id,
      deployment: createHash("sha256").update(deployment).digest("hex"),
      ...readSource(),
    });
  const original = identity();
  if (resume === undefined) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(marker, original, { flag: "wx", mode: 0o600 });
  }
  // Keep the file descriptor open until completion or process exit. Linux
  // releases the lock even if the runner is killed during a submission.
  const fd = openSync(marker, "r");
  try {
    execFileSync("flock", ["-n", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
  } catch {
    closeSync(fd);
    throw new Error(
      "Cannot lock this run. Check that flock is installed and the run is idle.",
    );
  }
  if (
    resume !== undefined &&
    (readSource().dirty || readFileSync(marker, "utf8") !== original)
  ) {
    closeSync(fd);
    throw new Error("Resume requires the same clean revision and deployment.");
  }
  console.log(`Chain run: ${id}`);
  return {
    dir,
    finish() {
      if (identity() !== original || readFileSync(marker, "utf8") !== original)
        throw new Error("Run or revision changed. Cannot publish evidence.");
      writeFileSync(marker, JSON.stringify({ id, completed: true }));
      closeSync(fd);
    },
  };
}
