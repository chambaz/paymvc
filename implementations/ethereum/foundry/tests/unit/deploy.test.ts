import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it.each(["Viem", "Forge"])(
  "keeps private RPC credentials out of %s failures",
  async (source) => {
    const cwd = await mkdtemp(resolve(".deployment-test-"));
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method } = JSON.parse(body);
      const result = method === "eth_chainId" ? "0x7a69" : "0x1";
      const payload =
        source === "Viem"
          ? { error: { code: -32602, message: req.url } }
          : { result };
      res.end(JSON.stringify({ id, jsonrpc: "2.0", ...payload }));
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Missing local port");
      const rpc = `http://127.0.0.1:${address.port}/private-path-marker?key=query-marker`;
      await writeFile(
        resolve(cwd, "forge"),
        `#!/bin/sh
echo "$RPC_URL"
echo "$RPC_URL" >&2
while [ $# -gt 0 ]; do
  if [ "$1" = "--cache-path" ]; then
    echo "$RPC_URL" > "$2.fixture"
  fi
  shift
done
exit 1
`,
        { mode: 0o700 },
      );
      const child = spawn(
        process.execPath,
        ["--import", "tsx", resolve("scripts/deploy.ts"), "--local"],
        {
          cwd,
          env: {
            ...process.env,
            RPC_URL: rpc,
            PATH: `${cwd}:${process.env.PATH}`,
          },
        },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => (output += chunk));
      const [code] = await once(child, "close");
      expect(code).toBe(1);
      expect(output).toContain(
        source === "Viem" ? "Deployment failed" : "forge script failed",
      );
      const markers = /private-path-marker|query-marker/;
      expect(markers.test(output)).toBe(false);
      for (const file of await readdir(cwd, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (file.isFile())
          expect(
            markers.test(
              await readFile(resolve(file.parentPath, file.name), "utf8"),
            ),
          ).toBe(false);
      }
    } finally {
      server.close();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  15000,
);
