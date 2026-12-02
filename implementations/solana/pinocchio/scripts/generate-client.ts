import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createFromJson, setFixedAccountSizesVisitor } from "codama";
import { renderVisitor } from "@codama/renderers-js";

// The IDL comes from the Codama attributes in the program source (tools/idl).
execFileSync("cargo", ["run", "--quiet", "--locked", "--package", "idl"], {
  stdio: "inherit",
});
const codama = createFromJson(await readFile("idl/paymvc.json", "utf8"));
// Every account has a fixed size. Record it, so the client gets `get<Account>Size()`.
codama.update(setFixedAccountSizesVisitor());
await codama.accept(
  renderVisitor(".", {
    generatedFolder: "src/chain/generated",
    syncPackageJson: false,
    erasableSyntax: true,
    kitImportStrategy: "rootOnly",
  }),
);
