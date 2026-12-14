import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { UserConfig } from "vite";
import { targets } from "../targets.ts";

const root = import.meta.dirname;

/** Build the shared page against one implementation. No runtime SDK registry. */
export function frontend(target: string, port?: number): UserConfig {
  const site = targets.find(
    (t) => resolve(root, "../implementations", t.path) === target,
  );
  if (!site) throw new Error(`Unknown implementation: ${target}`);
  const files = new Map(
    site.destinations.map(({ record }) => [
      record.replace(/^public\//, ""),
      resolve(target, record),
    ]),
  );
  return {
    root,
    envDir: target,
    cacheDir: resolve(target, "node_modules/.vite"),
    resolve: {
      alias: {
        "@": resolve(root, "src"),
        "@chain": resolve(target, "src/chain"),
      },
    },
    build: { outDir: resolve(target, "dist"), emptyOutDir: true },
    server: {
      port: port ?? site.destinations[0].port,
      strictPort: true,
      fs: {
        allow: [
          root,
          resolve(root, "../targets.ts"),
          resolve(root, "../node_modules"),
          resolve(target, "src"),
          resolve(target, "node_modules"),
        ],
        deny: [
          "**/.local/**",
          "**/.env*",
          "**/.git/**",
          "**/*.{key,crt,pem}",
          "**/target/**",
          "**/contracts/**",
          "**/broadcast/**",
        ],
      },
    },
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "paymvc-deployments",
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            const path = req.url?.split("?")[0];
            // Refuse private paths before Vite's HTML fallback handles a miss.
            if (
              path &&
              /^\/(?:\.local|target|contracts|broadcast)(?:\/|$)/.test(path)
            ) {
              res.writeHead(403).end();
              return;
            }
            const file =
              path === "/local.json"
                ? resolve(target, "public/local.json")
                : files.get(path?.slice(1) ?? "");
            if (!file) return next();
            try {
              const data = await readFile(file);
              res.setHeader("Content-Type", "application/json");
              res.setHeader("Cache-Control", "no-store");
              res.end(data);
            } catch {
              res.writeHead(404).end();
            }
          });
        },
        async generateBundle() {
          for (const id of this.getModuleIds()) {
            if (id.includes("/implementations/") && !id.includes(`${target}/`))
              this.error(`Unexpected implementation in this build: ${id}`);
          }
          for (const [fileName, path] of files) {
            this.emitFile({
              type: "asset",
              fileName,
              source: await readFile(path),
            });
          }
        },
      },
    ],
  };
}
