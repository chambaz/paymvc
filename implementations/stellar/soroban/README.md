# Stellar / Soroban

PayMVC on Stellar Testnet uses one disposable wallet per browser session.

Follow a payment from the [shared app](../../../frontend/src/app.tsx) through [the session hook](../../../frontend/src/hooks/use-demo.ts) to [payment construction and verification](src/chain/payments.ts) and [signing and confirmation](src/chain/transactions.ts).

## 1. Run

Use Node 24.21.0, Rust 1.96.0, Stellar CLI 30.0.1, and Soroban SDK 29.0.1 (locked in Cargo.toml). Install the Rust `wasm32v1-none` target. Build contracts with `stellar contract build`; bare `cargo build` does not process this SDK's contract specifications.

```bash
npm --prefix ../../.. ci
npx playwright install chromium
rustup target add wasm32v1-none
npm run contracts:build
npm run dev
```

Open http://127.0.0.1:5181. Select Create demo wallet, open Friendbot, then select Start demo. Use independent browser profiles for independent users.

### Local network

`npm run local` starts a fresh local network with Docker's Stellar Quickstart image (Core, RPC, Horizon, and Friendbot), deploys both contracts to it, and serves the app on http://127.0.0.1:5182. It needs Docker and free ports 8000 and 5182. The launcher pins the image digest and binds port 8000 to loopback.

```bash
npm run local
```

Each start replaces the container and deploys with a new salt, so the ledger and the contract address are new, and no browser session or live-test journal from an earlier run matches. The deployment record is written to `public/local.json`. Stop the command to remove the container.

Local passphrase: `Standalone Network ; February 2017`. RPC: `http://127.0.0.1:8000/rpc`. Horizon: `http://127.0.0.1:8000`. Friendbot: `http://127.0.0.1:8000/friendbot`.

## 2. Architecture

Chain code is in `src/chain/`:

- `config.ts` validates the deployment record, creates the RPC client, and formats XLM amounts.
- `session.ts` creates, validates, and stores the disposable key, the transaction journal, and the unresolved intent. `isAddress` is the one address rule for account (`G…`) and contract (`C…`) addresses, because a contract can register itself.
- `transactions.ts` builds, simulates, signs, saves, submits, and reconciles native transactions. `readContract` reads through simulation.
- `payments.ts` handles setup, sends, requests, approvals, and declines, and checks each on-chain effect. It also reads contacts, balance, and activity.
- `generated/specs.ts` holds the contract specs that `npm run contracts:build` reads from the WASM. The client encodes every argument and decodes every result with them (`contract.Spec`), so the app always matches the contract types. Do not edit it; `npm run check` fails if it is out of date.
- `errors.ts` names the contract error in a failed simulation, for example `Error(Contract, #2)` becomes "Choose a different, registered PayMVC account."

`../../../frontend/src/hooks/use-demo.ts` handles the browser lifecycle. `scripts/deploy.ts` runs the Stellar CLI deployment.

### Contract interface

`contracts/paymvc` implements the canonical interface:

| Function       | Signature                                                   |
| -------------- | ----------------------------------------------------------- |
| register       | `register(owner)`                                           |
| send           | `send(from, to, amount: i128, operation: BytesN<32>)`       |
| request        | `request(from, payer, amount: i128, operation: BytesN<32>)` |
| approve        | `approve(payer, from, operation)`                           |
| decline        | `decline(payer, from, operation)`                           |
| registered     | `registered(account) -> bool`                               |
| profile_count  | `profile_count() -> u64`                                    |
| profiles       | `profiles(start: u64, limit: u32) -> Vec<Address>`          |
| entry          | `entry(from, operation) -> Option<Entry>`                   |
| activity_count | `activity_count(account) -> u64`                            |
| activity       | `activity(account, before: u64, limit: u32) -> Vec<Entry>`  |
| token          | `token() -> Address` (the credits contract)                 |

`Entry { from, to, operation, amount, kind, state }`. `Kind { Transfer, Request }` and `State { Pending, Paid, Declined }` are `#[contracttype]` enums. Errors: `AlreadyRegistered`, `NotRegistered`, `InvalidParticipants`, `InvalidAmount`, `InvalidOperation`, `OperationUsed`, `NotFound`, `Unauthorized`, `NotPending`, `InvalidPage` (codes 1 to 10). The credits contract numbers its errors from 100, so a token error that passes up through `send` or `approve` cannot look like a PayMVC error.

Events (`#[contractevent]`): `Registered { account }`, `Created { from, to, operation, amount, kind }`, and `Resolved { from, to, operation, state }`. The participants are topics, so an indexer can filter by either one. The app reads state, not events; the events let explorers and indexers follow payments.

Native deviations from the canonical interface:

- **Explicit caller.** Soroban has no implicit caller. Each write names its signer (`owner`, `from`, or `payer`) and calls `require_auth` on it. `approve` and `decline` take `payer` first; a signer that is not the request's `to` gets `Unauthorized`.
- **One signature for the app and the token.** `send` and `approve` call the token's `transfer`, which calls `require_auth` on the same address. The user's authorization covers the PayMVC call and that nested call, so the payment needs no allowance or second signature. The tests check this authorization tree. The signer is also the transaction's source account, so its authorization uses source-account credentials and needs no separate signature. A contract wallet, or a transaction that another account submits, would sign address credentials with an expiration ledger instead.
- **Amount type.** `i128`, the SEP-41 amount type.
- **Token address.** `token()` returns the credits contract that the app constructor deployed.

### Storage

An entry is stored under its key `(from, operation)`; there is no global entry ID. Each account has an activity count and a numbered list of `(from, operation)` keys. `activity` returns the entries with index below `before`, newest first. The client starts with `before = activity_count` and continues below the oldest row it read, so a new record cannot shift a later page.

Registration atomically adds membership, appends the address to the directory, and mints exactly 100 credits. The token address is in instance storage, which only the constructor writes. The directory count, profiles, directory members, entries, and activity are in persistent storage. The count has its own entry, so a registration does not write the instance that every call reads. A profile holds its directory index. Directory pages contain at most 50 addresses in registration order. The frontend reads at most six entries to show five other addresses, excludes self, and retains recipient selection during pagination.

**Concurrent writes.** Simulation fixes each transaction's footprint: the storage keys it may read and write. Two keys depend on a counter that the contract reads when it runs: the next directory slot, `Member(count)`, and an account's next activity slot, `Activity(account, count)`. If another registration or payment changes the same counter after simulation, the write falls outside the footprint. The transaction fails on chain with `Error(Storage, ExceededLimit)`. No credits move, but the fee is spent. When the RPC returns diagnostic events, the client explains the conflict. Otherwise it reports a failed transaction. An explicit retry simulates again with the same operation ID.

The local tests race two registrations and two sends to one recipient. For a shared recipient, the tests check both histories and balances before and after retrying the losing send. A separate test sends between two disjoint pairs. These payments use independent activity counters.

Every write extends the TTL of the contract instance and of each persistent entry it writes, toward 518,400 ledgers, about 30 days (capped by the network maximum). A payment also extends both participants' profiles and their directory entries, so active users stay live and listed. Entries and activity records are extended only when they are written, so old ones are archived after about 30 days. Each crate has one TTL helper, `keep`. Reads do not extend TTL: they are simulations, so an extension would not persist. Archived persistent entries keep their identity, so an archived profile or operation is never treated as new. Since Protocol 23, a transaction restores the archived entries that it needs: simulation marks them, and the invocation restores them. If simulation returns a separate restore preamble, the restore does not fit in one transaction; the client then signs nothing and asks the maintainer to restore the data. Any funded account could submit that `RestoreFootprint` transaction, but it is a separate signed transaction with its own fee, outside the operation that the user asked for, so the app does not send one for the user.

## 3. Token model

PayMVC uses a custom zero-decimal SEP-41 contract, not the Stellar Asset Contract (SAC). The SAC always has 7 decimals, so external transfers could create fractional balances that the app cannot show as whole credits. The SAC also needs an issuer account and trustlines: a direct transfer to an unregistered account would fail until that account adds a trustline.

`contracts/credits` implements SEP-41 with zero decimals. It is written out in full so the code is easy to read. For a production token, start from OpenZeppelin's audited [`stellar-tokens`](https://github.com/OpenZeppelin/stellar-contracts), which supports zero decimals; `stellar-tokens` 0.8.0 targets soroban-sdk 28, and this project uses 29. The PayMVC constructor deploys it with the app as its immutable mint authority, so only `register` can mint. It has no upgrade entry point. Credits are separate from XLM fees and account reserves. Standard transfers support unregistered recipients, allowances, and muxed addresses. SEP-41 also requires authorized burn methods; these are native token methods, not PayMVC actions. External token transfers and burns change balances without adding app activity. `decline` does not call the token contract.

Balances use persistent storage; writes extend their TTL. Allowances use temporary storage and expire after the approved ledger.

## 4. Funding

Public demos use Stellar Testnet with passphrase `Test SDF Network ; September 2015`. Friendbot creates and funds a test account. The browser saves one disposable signing key locally before funding. Use this wallet only for test assets.

The displayed funding requirement is 5 XLM: 1 XLM for the account's minimum balance, up to 2.5 XLM for the call that extends the contract TTL (about every 15 days), and fees. Other registrations and payments cost from 0.0004 to 0.06 XLM each on Testnet. Friendbot sends 10,000 XLM. Registration allocates 100 credits once and adds the address to the directory. Setup creates no contacts or activity.

## 5. Confirmation and recovery

`src/chain/transactions.ts` simulates each contract call before signing to obtain resources, fees, and restoration requirements. A failed simulation is reported by its contract error name, and nothing is signed. A transaction that fails on chain is reported from its diagnostic events when the RPC returns them: a contract error by name, and a write outside the footprint as a concurrent change. The inclusion fee is the network's recent 90th percentile (`getFeeStats`), from 0.001 to 0.01 XLM, so a transaction lands under surge pricing instead of expiring. The client saves the envelope, hash, and preparation ledger before broadcast. Confirmation requires RPC `SUCCESS` in a closed ledger, followed by an application-state check. Stellar uses consensus finality rather than an EVM-style confirmation depth; this threshold still depends on the connected RPC and network.

Signed envelopes expire after 180 seconds of ledger time. For a missing transaction, the client checks that the latest closed ledger is past the deadline. If the RPC retains history back to the preparation ledger, the missing hash proves expiry. Otherwise, the client checks `entry(from, operation)` or `registered` at or after the ledger that established expiry. An older simulation or an unavailable read leaves the outcome unknown. The client keeps the signed bytes. An external token transfer has no PayMVC entry, so missing history alone cannot release it.

Before submission, the client checks for the expected effect. A matching entry or registration can confirm a saved transaction even after the RPC drops its history. If the opposite request response won, the client reports the terminal state and releases the losing action. While the envelope is valid, recovery checks the same hash and can rebroadcast the same bytes. After proven expiry or failure, an explicit retry can sign again with the same application operation ID.

The browser verifies the network passphrase, both WASM hashes, the token address, and its zero decimals once per page load, before the first operation. It reads the XLM balance from the RPC (`getLedgerEntries`), so the browser makes no Horizon calls. The deploy script uses the RPC too. The live and evidence scripts read account history from Horizon, which keeps it longer than the RPC.

The browser uses Web Locks for one writer per session. Reload restores saved identities and unresolved operations. Setup performs one automatic recheck for unknown or delayed outcomes; interactive actions recheck delayed state once. Further recovery requires explicit retry. Reset clears only this deployment's browser session and does not cancel chain transactions.

## 6. Deploy

The deployment uses the Stellar CLI:

```bash
stellar contract upload --wasm target/wasm32v1-none/release/demo_credits.wasm --optimize=false
stellar contract upload --wasm target/wasm32v1-none/release/paymvc.wasm --optimize=false
stellar contract deploy --wasm-hash <paymvc hash> --salt <salt> -- --token_wasm <credits hash>
```

`npm run deploy` runs these commands (each with `--source-account deployer` and the network's RPC and passphrase). The PayMVC constructor deploys the credits contract. The script then only verifies the deployment and writes `public/deployment.json`.

```bash
npm run contracts:build
npm run deploy             # verify the recorded Testnet deployment
npm run deploy -- --replace # deliberately replace it with a new app and token
LOCAL=1 npm run deploy     # a running local network; `npm run local` runs it for you
npm run test:live
npm run test:live:browser
```

The script checks the network passphrase first. On Testnet, if `public/deployment.json` exists, the default command verifies the recorded contracts and compares both local WASM hashes. This needs no private key or salt. A failed check stops the command before funding or upload. Use `--replace` only to start a new directory, token and wallet namespace, including after a Testnet reset.

For an initial deployment or explicit replacement, the script:

1. Creates the `deployer` CLI identity if it is missing and funds it with Friendbot when it has less than 100 XLM.
2. Uploads both WASM files and checks that each returned hash equals the SHA-256 of the local file.
3. Computes the contract ID from the deployer and a saved salt (`stellar contract id wasm`). It deploys only if that contract does not exist yet.
4. Verifies the network, code hashes, token address, and zero decimals, then writes the record.

Keep the deployer key and salts in `.local/cli-<network>/` private. If a replacement is interrupted before the record changes, repeat it with the same files. The salt depends on the previous contract ID and both WASM hashes. The script checks the resulting contract ID before deployment. After the record changes, another `--replace` starts another deployment. `RPC_URL` selects a private Testnet endpoint for the script only. The record uses the public endpoint. Local deployments always use loopback.

If an instance is archived after inactivity, the browser cannot verify its code hash. Restore the original instance with a funded maintainer account. Use the affected `contract` or `token` address from `public/deployment.json`. For archived code, use `--wasm-hash` with the corresponding `codeHash` or `tokenHash`. Then run `npm run deploy` to verify the original deployment.

```bash
stellar --config-dir .local/cli-testnet contract restore --network testnet --source-account deployer --contract-id <address>
```

Friendbot funds users A and B in both live commands; the deployer does not fund them. Testnet resets invalidate deployments and sessions; redeploy and reset the browser after a network reset.

## 7. Verification

```bash
npm run check
npm test
cargo clippy --all-targets --all-features --locked -- -D warnings
npm run build
npm run test:e2e
npm run test:conformance
LOCAL=1 npm run test:live            # needs `npm run local` running
LOCAL=1 npm run test:live:browser    # starts its own local network
```

Rust contract tests are in `contracts/paymvc/src/tests.rs` and `contracts/credits/src/tests.rs`, and run without Docker. `docs/testing.md` at the repository root lists the contract cases. `contractTests` in `implementation.json` maps each case to the tests that cover it. It lists the tests of Stellar-only behavior as native: authorization trees, state archival, instance and persistent storage, and the SEP-41 credits token. The tests do not check events, because the app reads state, not events. `npm test` builds both WASM files first, because the app tests deploy the credits WASM through the real constructor. `rust-toolchain.toml` pins Rust 1.96.0, so local and CI builds produce the same WASM and the same code hashes. Unit tests are in `tests/unit/`.

Browser tests start their own local network through the launcher (see [Local network](#local-network)) and stop it at the end, so they need Docker and free ports 8000 and 5182. Run browser suites sequentially. Both 1440×1000 and 390×844 run dashboard accessibility checks in light and dark mode. Tests also cover failed contact reads, selection during pagination and recovery in another tab. The Rust tests advance the ledger past the storage lifetime, restore an inactive request and check that only one approval moves credits. Traces and video are disabled to keep local signing data out of artifacts. `npm run test:conformance` checks deployment records, contract test coverage and evidence.

### Evidence

`npm run test:live` (chain) and `npm run test:live:browser` (desktop and mobile) run the shared scenario on Testnet and write `evidence/testnet.json` in the format of `../../../conformance/evidence.schema.json`. Each command replaces only its own section. If the deployment changed, the file starts again. `scripts/evidence.ts` reads the final balances and activity counts from the contracts and the transaction hashes, in scenario order, from Horizon. It validates the file before it writes it. `npm run check` validates every `evidence/*.json`.

Each chain run creates fresh wallets in `.local/runs/<id>/`. To resume an interrupted run on the same clean revision and deployment, use `RESUME_RUN=<id> npm run test:live`. Local runs and repository changes outside `implementations/*/*/evidence/*.json` keep evidence private.

## 8. References

- [Stellar development setup](https://developers.stellar.org/docs/build/smart-contracts/getting-started/setup)
- [State archival and restoration](https://developers.stellar.org/docs/learn/fundamentals/contract-development/storage/state-archival)
- [Soroban SDK](https://docs.rs/soroban-sdk/29.0.1/soroban_sdk/)
