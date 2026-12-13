import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import test from "node:test";
import { targets } from "../targets.ts";

test("the static build rejects a missing or unknown service before installing", () => {
  for (const name of ["", "web", "../solana/anchor"]) {
    const result = spawnSync(process.execPath, ["build-site.mjs"], {
      env: { RAILWAY_SERVICE_NAME: name },
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Select a PayMVC demo/);
  }
});

for (const { service, path } of targets) {
  test(`${service} checks shared and target files on push and pull request`, () => {
    const name = service === "evm" ? "ethereum" : service;
    const source = readFileSync(`.github/workflows/${name}.yml`, "utf8");
    const filters = source.match(/    paths:\n(?:      - .+\n)+/g);
    assert.equal(filters?.length, 2);
    for (const filter of filters) {
      const patterns = [...filter.matchAll(/- "(.+)"/g)].map((m) => m[1]);
      const triggers = (file) => patterns.some((p) => matchesGlob(file, p));
      for (const shared of [
        "frontend/src/app.tsx",
        "conformance/scenario.ts",
        "targets.ts",
        "package-lock.json",
        "Dockerfile",
        ".dockerignore",
        "build-site.mjs",
      ])
        assert.ok(triggers(shared), shared);
      for (const other of targets) {
        const dir = `implementations/${other.path}`;
        assert.ok(triggers(`${dir}/package.json`));
        assert.equal(
          triggers(`${dir}/src/chain/payments.ts`),
          other.path === path,
        );
      }
    }
  });
}
