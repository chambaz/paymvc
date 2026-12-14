# Add an implementation

This guide explains how to add PayMVC for a new chain or framework. Read the [specification](../SPEC.md) first. A pull request that follows these steps is ready for review.

## What an implementation is

An implementation is one private npm workspace:

```text
implementations/<chain>/<framework>/
```

For example, `implementations/solana/anchor`. The folder contains everything for that chain:

- the contract or program, and its tests
- the native TypeScript for signing, reads and writes
- deployment scripts and the public deployment record
- unit, browser, and live-testnet tests
- a README and an `implementation.json` manifest

Use `npm ci` at the repository root. Commit changes to the root lockfile. Do not import code from another implementation.

If a new network uses the same execution model as an existing implementation, add a network configuration instead of a new folder. For example, Base, Monad, and Robinhood Chain are network configurations in `implementations/ethereum/foundry/src/networks/`.

### Names

A network can have implementations in several frameworks, for example Solana with Anchor and with Pinocchio. The names depend on how many frameworks the network has:

| Item               | One framework          | Two or more frameworks             |
| ------------------ | ---------------------- | ---------------------------------- |
| Selector ID        | `<network>`            | `<network>-<framework>`            |
| Selector variable  | `VITE_<NETWORK>_URL`   | `VITE_<NETWORK>_<FRAMEWORK>_URL`   |
| Subdomain          | `<network>.paymvc.com` | `<network>-<framework>.paymvc.com` |
| CI workflow        | `<network>.yml`        | `<network>-<framework>.yml`        |
| Landing page link  | The implementation     | The newest implementation          |
| `<network>` domain | The implementation     | Serves the newest one              |

When a network gets a second framework, rename its first implementation to the longer form in the same pull request, or in a pull request just before it. The landing page keeps one link per network, with the variable `VITE_<NETWORK>_URL`.

## Two rules

**Same app.** All implementations share the same screens, behavior, names, and data shapes. A reader compares two folders and sees only what the platforms do differently.

**Best on each chain.** Use the platform's native tools and normal patterns. If the chain has a better mechanism, use it, even when other chains cannot. Examples are batched calls, signer authorization, object ownership, and storage that is safe for parallel execution. Do not copy another chain's workaround. Document each difference in your README and in the [comparison](comparison.md).

## Steps

### 1. Start from an existing implementation

Use the closest native implementation as a guide. Create a private package in
`implementations/<chain>/<framework>/`. Declare its SDK dependencies and
`@paymvc/frontend` in `package.json`. Run `npm install` at the root. Keep the
license, notices, native scripts, deployment record and tests in the workspace.
Import the [shared application](frontend-architecture.md) through the Vite
configuration. Map `@chain/*` to `src/chain/*` in `tsconfig.json` and include
the shared sources. Use the root scenario and schemas in `conformance/`.

### 2. Write the contract

Follow [contract requirements](contract-interface.md). In summary:

- Registration records the caller once and allocates 100 credits atomically.
- Credits use the chain's standard fungible token with zero decimals. If you use another model, explain why in your README.
- Send, request, approve, and decline follow the rules for authorization, amounts, and states.
- The directory and the activity history are readable on-chain in bounded pages.

Write contract tests for authorization and failure paths, not only the happy path. See [testing](testing.md).

### 3. Write the chain module

Replace the contents of `src/chain/` with your chain's code. Keep the same module names and exports. `frontend/src/app.tsx` connects the chain module to the shared view.

Follow [transaction recovery](recovery.md). Save each signed transaction before you broadcast it. Never issue a second payment when the outcome of the first is unknown.

### 4. Deploy to a public testnet

- Add a `deploy` script that a maintainer can run again safely. A rerun resumes or checks the existing deployment. It never deploys a new app unless the maintainer asks for it, for example with `--replace`: a new app moves every wallet, the directory, and the evidence to an empty deployment.
- Let `RPC_URL` select a private endpoint for the script. Keep that URL out of the deployment record, the output, and command lines: pass it to CLIs through the environment or a private (0600) config file.
- Commit the public deployment record (for example `public/deployment.json`). Never commit keys.
- Verify the deployment in the browser before the first write: network identity, contract code, and token settings.
- Link a faucet. If the faucet needs sign-in or has limits, say so in your README.
- Build from the repository root with `docker build --build-arg RAILWAY_SERVICE_NAME=<service> .`. Serve the image and check it with `node conformance/preview.mjs <service> <url>`.
- Copy `web/Caddyfile.template` and add your public RPC hosts to `connect-src`. Change nothing else. The browser blocks calls to any other host. To check, serve the build with this file and look for Content Security Policy errors in the browser console.

### 5. Add the chain to the selector

Add the service, workspace path, destinations, ports and deployment records to `targets.ts`. Add the selector variable to `frontend/src/components/payments-view.tsx` and `Dockerfile`. Then:

- Use `<chain>-<framework>` for the manifest ID. The selector ID names a destination. For example, `ethereum-foundry` serves `ethereum`, `base`, `monad` and `robinhood`.
- Map public deployment fields to evidence fields in `conformance/inventory.mjs`. Add the native transaction format and ordered steps to `conformance/proof.mjs`.
- Add your destination to the `switching.spec.ts` browser test in each implementation, and to the destination list in Thruput's selector test (`tests/e2e/payments.spec.ts`).
- Set the selector variable to your hosted address in the hosting settings of every implementation's site. On Railway, these are service variables. The landing page links each network to its newest implementation with `VITE_<NETWORK>_URL`; add or update it as described in step 8.

Use the next free ports from this table: one for `npm run dev`, and the next one for the browser tests. Some implementations also serve `npm run local` on their browser test port.

| Implementation        | `npm run dev` | Browser tests |
| --------------------- | ------------- | ------------- |
| Landing page (`web/`) | 5170          |               |
| Ethereum              | 5173          | 5174          |
| Solana / Anchor       | 5175          | 5176          |
| Base                  | 5177          |               |
| Monad                 | 5179          |               |
| Stellar               | 5181          | 5182          |
| Sui                   | 5183          | 5184          |
| Aptos                 | 5185          | 5186          |
| Robinhood             | 5187          |               |
| Thruput               | 5189          | 5190          |
| Solana / Pinocchio    | 5191          | 5192          |
| EVM network tests     |               | 5198          |
| EVM visual tests      |               | 5199          |

The four EVM networks share one browser test port.

### 6. Test

- Contract tests: see [testing](testing.md#contract-tests).
- Unit tests: amounts, sessions, transactions, and recovery.
- Browser tests: the shared scenario with two independent users, at desktop and mobile sizes, in light and dark mode.
- Live test: the shared scenario on the public testnet.

### 7. Record evidence

For a new implementation without public evidence, set `status` to `development` and `awaitingFirstRun` to `true`. Squash the code PR first. Test the merged commit, then submit the evidence in a separate PR. Remove `awaitingFirstRun` in the next code update. Release verification requires all destinations, including new ones. See [testing](testing.md#evidence).

### 8. Document

Add the implementation to each place that lists the implementations:

- the tables in `README.md` and `docs/README.md`
- every table in `docs/comparison.md` and its native differences
- the per-chain table in `docs/recovery.md`
- the native differences table in `docs/contract-interface.md`
- the selector order in `docs/ui.md`
- the network list in `web/src/main.tsx`, with its `VITE_<NETWORK>_URL` and local port, a monochrome icon in `web/src/assets/networks/`, and the icon's source in `web/src/assets/README.md`
- the `networks` list in `web/scripts/assets.mjs`, which draws the link preview image. Run `npm run assets` in `web/` and commit the new `web/public/og.png`.

A new framework on a network that is already listed adds no row to `docs/recovery.md`, no icon, and no link preview change. In `web/src/main.tsx`, it changes only the network's default port.

Write a README with these sections:

1. Run
2. Architecture
3. Token model
4. Funding
5. Confirmation and recovery
6. Deploy
7. Verification
8. References

Add `implementation.json`. It must validate against `conformance/manifest.schema.json`.

### 9. Add CI

Copy an existing workflow in `.github/workflows/` and change the folder, the `paths` filters, and the toolchain steps. It runs `npm run check`, `npm test`, `npm run build`, `npm run test:e2e`, and `npm run test:conformance`. Pin each action to a commit SHA, and pin and verify each toolchain: check a download against its published SHA-256, or install an exact version with a lock file (for example `cargo install --locked`).

## Pull request checklist

- [ ] A clean root `npm ci` lets you build the workspace with Node alone.
- [ ] Shared files are unchanged, or changed in every implementation.
- [ ] The contract meets [contract requirements](contract-interface.md), with tests for authorization and failure paths.
- [ ] The frontend uses the same module layout and exports.
- [ ] Signed transactions are saved before broadcast, and recovery follows [transaction recovery](recovery.md).
- [ ] No key appears in logs, URLs, APIs, commits, or test artifacts.
- [ ] The token model uses the chain's standard token with zero decimals, or the README explains why not.
- [ ] The selector lists the new implementation in every implementation, with a free port.
- [ ] The README tables, the docs tables, and the landing page list the new implementation.
- [ ] Browser tests pass at desktop and mobile sizes, in light and dark mode.
- [ ] The manifest identifies a first run or has complete evidence. Public acceptance follows the code merge.
- [ ] The README has the standard sections and documents each native difference.
- [ ] `implementation.json` validates against the schema.
- [ ] CI runs the implementation's checks.
