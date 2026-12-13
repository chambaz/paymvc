// Run against the static image, not Vite's development server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { targets } from "../targets.ts";

const [, , service, origin] = process.argv;
const site = targets.find((target) => target.service === service);
assert.ok(site && origin, "Usage: node conformance/preview.mjs SERVICE URL");
const folder = `implementations/${site.path}`;
const template = readFileSync(`${folder}/Caddyfile.template`, "utf8");
const policy = template.match(/Content-Security-Policy "([^"]+)"/)[1];
async function get(path, status = 200) {
  const response = await fetch(new URL(path, origin), {
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, status, path);
  assert.equal(response.headers.get("content-security-policy"), policy);
  return response;
}
await (await get("/health")).text();
await (await get("/assets/missing.js", 404)).text();
const page = await get("/");
assert.equal(page.headers.get("cache-control"), "no-cache");
const html = await page.text();
const script = html.match(/src="(\/assets\/[^"]+\.js)"/)[1];
const asset = await get(script);
assert.match(asset.headers.get("cache-control"), /immutable/);
assert.ok((await asset.text()).length > 0);
for (const { record } of site.destinations) {
  const response = await get(record.replace(/^public\//, ""));
  assert.equal(response.headers.get("cache-control"), "no-cache");
  assert.deepEqual(
    await response.json(),
    JSON.parse(readFileSync(`${folder}/${record}`, "utf8")),
  );
}
console.log(`${service}: static assets, deployment records and headers match.`);
