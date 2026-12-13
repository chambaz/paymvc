import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { targets } from "./targets.ts";

const service = process.env.RAILWAY_SERVICE_NAME;
const target = targets.find((item) => item.service === service);
if (!target) throw new Error("Select a PayMVC demo with RAILWAY_SERVICE_NAME.");
const cwd = `implementations/${target.path}`;
// An unset URL must never send a hosted visitor to the local dev server.
for (const id of [
  "landing",
  ...targets.flatMap((site) => site.destinations.map((d) => d.id)),
]) {
  const key = `VITE_${id.toUpperCase().replaceAll("-", "_")}_URL`;
  const host = id === "landing" ? "www" : id;
  process.env[key] ||= `https://${host}.paymvc.com`;
  if (new URL(process.env[key]).protocol !== "https:")
    throw new Error(`${key} must be an HTTPS URL.`);
}
execFileSync("npm", ["ci", "--include=dev", "--no-audit", "--no-fund"], {
  cwd,
  stdio: "inherit",
});
execFileSync("npm", ["run", "build"], { cwd, stdio: "inherit" });
cpSync(`${cwd}/dist`, "dist", {
  recursive: true,
  force: false,
  errorOnExist: true,
});
const template = readFileSync(`${cwd}/Caddyfile.template`, "utf8");
writeFileSync(
  "Caddyfile",
  template
    .replace("{{.DIST_DIR}}", "/srv/paymvc")
    .replace("{{if .IndexFallback}} /index.html{{end}}", " /index.html"),
);
