# Thruput / Rust

A browser-to-contract payments demo on Thruput. It uses Thruput CLI 0.48.1 with the hog-devnode 0.1.37 runtime, the Rust SDK 0.64.0, the standard ERC-20 interfaces 0.1.79, and the `@thruputchain/client` 0.30.0 TypeScript client. Each session controls one disposable wallet.

Follow a payment from the [shared app](../../../frontend/src/app.tsx) through [the session hook](../../../frontend/src/hooks/use-demo.ts) to [payment construction and verification](src/chain/payments.ts) and [signing and confirmation](src/chain/transactions.ts).

## 1. Run

Use Node 24.21.0. Run commands from this directory:

```sh
npm --prefix ../../.. ci
npm run dev
```

Open <http://127.0.0.1:5189>. Click **Create demo wallet**, copy its address, and fund it through the linked faucet. The wallet needs **10 native tokens**. Click **Start demo** to register and receive 100 credits. The faucet sets its own allocation and limits. The explorer may require sign-in.

`npm run local` starts a disposable local node with `thruput node`, deploys both contracts to it, and serves the app on <http://127.0.0.1:5190>. It needs the [Thruput CLI](#7-verification), its local runtime (`thruput toolchain install`), and free ports 9590 and 5190. The node keeps its state in `.local/local-node/`, not in the CLI's default location, so it runs beside your own `thruput node`. The node funds the local deployer at genesis, and the deployment record is written to `public/local.json`. Each start makes a new chain with a random network hash, so a rerun never reuses an earlier deployment or session. Fund a wallet from the node's faucet, using the private CLI configuration that `npm run local` records:

```sh
XDG_CONFIG_HOME=.local/local-cli thruput airdrop <address> --amount 10 --profile local --rpc-url http://127.0.0.1:9590 --yes
```

Stop the command to stop the node.

Wallet creation saves a key locally and submits no transactions. Each browser context controls one wallet. The app needs browser storage and Web Locks. Use a separate browser profile for a second user. Keep these test keys away from valuable assets.

## 2. Architecture

The Cargo workspace has two contracts:

- `contracts/paymvc`: the app. `src/implementation.rs` holds the contract; `src/main.rs` is the RV32 entry point.
- `contracts/credits`: the token, an ERC-20 with metadata, modeled on the maintained [ERC-20 example](https://github.com/thruputchain/thruput-examples/tree/main/contracts/erc20).

`npm run contracts:build` writes `target/thruput/paymvc.rv32a` and `target/thruput/credits.rv32a`, and generates the TypeScript bindings in `src/chain/generated/` from the contract specs. Do not edit generated files.

Chain code is in `src/chain/`:

- `config.ts`: deployment record, RPC client, native-token formatting.
- `session.ts`: one Ed25519 seed, deployment-bound storage, intent validation, exact amounts.
- `transactions.ts`: atomic wallet batches, signing, saved signed bytes, receipt reconciliation, and expiry checks.
- `payments.ts`: deployment checks, registration, payments, requests, and contact, balance, and activity reads.

`../../../frontend/src/app.tsx` maps chain data to the shared view. `scripts/deploy.ts` runs the Thruput CLI deployment.

### Contract interface

`contracts/paymvc` implements the canonical interface:

| Function       | Signature                                                       |
| -------------- | --------------------------------------------------------------- |
| register       | `register()`                                                    |
| send           | `send(to, amount: i128, operation: SHA256Hash)`                 |
| request        | `request(payer, amount: i128, operation: SHA256Hash)`           |
| approve        | `approve(from, operation)`                                      |
| decline        | `decline(from, operation)`                                      |
| registered     | `registered(account) -> bool`                                   |
| profile_count  | `profile_count() -> u64`                                        |
| profiles       | `profiles(start: u64, limit: u64) -> Vec<ContractAddress>`      |
| entry          | `entry(from, operation) -> Option<Entry>`                       |
| activity_count | `activity_count(account) -> u64`                                |
| activity       | `activity(account, before: u64, limit: u64) -> Vec<Entry>`      |
| initialize     | `initialize(credits)`: runs once, inside the deploy transaction |
| credits        | `credits() -> Credits`                                          |

`Entry { from, to, operation, amount, kind, state }`. `Kind { Transfer, Request }` and `State { Pending, Paid, Declined }` are `#[contract_type]` enums. Errors (`PaymentError`, codes 1 to 10): `AlreadyRegistered`, `NotRegistered`, `InvalidParticipants`, `InvalidAmount`, `InvalidOperation`, `OperationUsed`, `NotFound`, `Unauthorized`, `NotPending`, `InvalidPage`. The caller is the implicit `get_caller()`.

Native deviations from the canonical interface:

- **Smaller pages.** The runtime return buffer limits one call's result. `profiles` accepts `limit` 1 to 25 and `activity` 1 to 5; a larger limit fails with `InvalidPage`. The client reads 50 activity records as ten pages in one batched RPC read.
- **Payment authorization.** `send` and `approve` move credits with `transfer_from`. The client sends each payment as one atomic wallet transaction: allow PayMVC exactly the amount on the token, then call PayMVC. See [Token model](#3-token-model).
- **Token errors.** Insufficient credits or a missing allowance fail with the token's `ERC20Error::TooLarge`, which the cross-contract call propagates.
- **Typed token address.** `Credits` is `Address<(ERC20Client, ERC20MetadataClient)>`: the token address, typed by the interfaces PayMVC calls. It encodes as a plain `ContractAddress`, so the ABI and the generated bindings are the same.
- **Initializer.** `initialize(credits)` binds the token and makes PayMVC its only minter. The deployment runs it atomically. A second call fails with `Unauthorized`.
- **Amount type.** `i128`, the ERC-20 interface amount type.

### Storage

An entry is stored in `entries: Map<from, Map<operation, Entry>>`, so its key is `(from, operation)`. There is no global entry ID or counter. `directory` is a vector in registration order. Each account's `history` is a vector of `EntryKey { from, operation }`. `activity` returns the entries with history index below `before`, newest first. The client starts with `before = activity_count`, so a new record cannot shift a later page.

`register` sets membership, appends the directory, and mints 100 credits in one call, so setup confirms registration by reading `registered` alone: the call cannot succeed with only part of its effect.

The contract emits `Registered`, `Created`, and `Resolved` events (`#[derive(Event)]`, declared with `emits(...)`, so they are in the contract spec and the generated bindings). `Created` has the sender and the recipient (or payer) as topics, and `Resolved` the requester and the payer, so an indexer can filter by either participant. The app reads state, not events; the events let explorers and indexers follow payments.

Registration, entry creation, and request resolution use exclusive storage writes. On Thruput, identical ordinary writes can merge, so they cannot protect one-time allocation, operation IDs, or approval.

A vector push writes its length with an exclusive lock. So at most one registration, and one history change per account, can land in each block. Every payment writes both participants' histories, so two payments to one account in the same block conflict, while payments between other accounts do not. The node excludes the later transaction from the block and does not retry it. The client sends the same signed bytes again (see [Confirmation and recovery](#5-confirmation-and-recovery)), so the payment lands in a later block. The credits token is never the conflict: its balances are `Balance` values, whose credits merge.

This limit comes from the ordered lists that PayMVC needs: a stable directory and an absolute activity cursor. Thruput has no storage type that appends to an indexed list without a shared length. `RCQ<T>` takes concurrent inserts, but its entries are consumed in order, not read at a stable index.

## 3. Token model

`contracts/credits` is a standard ERC-20 with metadata. The ERC-20 interfaces are published crates, but no implementation is, so the token is modeled on the maintained [ERC-20 example](https://github.com/thruputchain/thruput-examples/tree/main/contracts/erc20). The tests run the published ERC-20 conformance suite (`thruput-erc20-native-test`) against it, natively and as RV32. It has no clawback, burn, or upgrade path. Amounts are exact `i128` whole credits. Balances always come from `get_balance_of`.

- PayMVC's initializer sets the token to zero decimals, symbol `CREDITS`, and administrator PayMVC. Only the administrator can mint, and PayMVC mints only in `register`, 100 per address, once.
- Direct ERC-20 transfers work, including to unregistered accounts, and add no PayMVC activity.
- `decline` does not call the token.

**Payment authorization.** Three native options were considered:

1. **Atomic wallet batch (chosen).** A pubkey account's DefaultWallet runs up to 16 calls in one transaction, atomically ([Send transactions](https://www.thruput.network/docs/typescript/transactions/#execute-multiple-calls)). A payment is `adjust_allowance(PayMVC, amount)` followed by `send` or `approve`. `adjust_allowance` adds the amount to the allowance, and `transfer_from` spends exactly that amount, so the batch leaves the allowance as it was. A failed payment reverts both calls. An approval allows the amount that the request holds on chain. That is one user transaction per payment. The swap example uses the same allowance-then-call pattern ([Build an AMM](https://www.thruput.network/docs/guides/build-an-amm/)).
2. **Typed auth tokens (`Signed<T>`).** A contract mints them; `consume()` proves only the minter ([Authorization](https://www.thruput.network/docs/contracts/authorization/#auth-tokens-and-signedt)). The DefaultWallet's `execute(calls)` forwards plain calls and cannot mint tokens. Each user would need a custom wallet contract, such as the SDK's `permit_wallet`. Detached signatures that become `Signed<T>` have not landed yet.
3. **Plain allowance, as on EVM.** This needs a separate approval transaction and leaves a standing allowance.

## 4. Funding

Fund the displayed address with Futurenet native tokens before registration. One native token is 10,000,000 base units.

Each transaction reserves gas as scheduling capacity: one base unit per unit of gas. A PayMVC call gets 1,000,000 gas and an allowance change 500,000. The wallet adds 250,000 for its own work. So a payment reserves at most 0.175 native tokens while it is scheduled. Gas is not a token fee. The budgets keep headroom over measured use: on hog-devnode 0.1.37, a whole registration used 204,000 gas, a first send 371,000, a request 207,000, an approval 214,000, and a decline 49,000.

Contract storage uses each contract's own balance. The deployment funds each contract with 25 native tokens. Measured deposits, in base units:

| Operation | PayMVC storage                                     | Credits storage                              |
| --------- | -------------------------------------------------- | -------------------------------------------- |
| Register  | 24,330                                             | 12,000, the new balance                      |
| Send      | 38,280, plus 12,010 for each account's first entry | 0, or 12,000 for the payer's first allowance |
| Request   | 38,280, plus 12,010 for each account's first entry | 0                                            |
| Approve   | 0                                                  | 0, or 12,000 for the payer's first allowance |
| Decline   | 0                                                  | 0                                            |

A spent allowance keeps its storage item at zero, so only a payer's first payment pays its deposit. So 25 native tokens fund about 6,500 entries between active users, or 10,000 registrations. Futurenet's `getChainConfig` reports the same storage costs as the local node. If a contract cannot fund a write, the node excludes the transaction with `insufficientFunds`. The app then says that storage funding is low, and the maintainer must fund the contract. The app never reports a failed or unknown operation as successful.

## 5. Confirmation and recovery

The general policy is in [transaction recovery](../../../docs/recovery.md).

- Signed bytes and their hash are saved before broadcast. If the save fails, nothing is broadcast.
- Confirmation needs a successful committed receipt and the expected entry: participants, amount, kind, and state. The session records the receipt's block, and later reads wait for that state height. A receipt is not a claim of irreversible finality.
- The node never retries a transaction by itself. While the client waits, it sends the same bytes again when the scheduler permits another attempt, as the [transaction status guide](https://www.thruput.network/docs/typescript/transaction-status/#resubmission-and-replacement) describes: after `retry` (for example, a block excluded it after a lock conflict), and after `dropped` for insufficient native tokens, which funding can fix. Resends back off from one second, doubling each time, and stop at expiry, which the scheduler reports as another `dropped` cause. A recheck also sends the bytes once when the node reports `unknown`, because it may never have received them. Any other `dropped` cause means the transaction must change, so it is not resent. The same bytes can land at most once.
- A timeout, an advisory failure, a failed lookup, or a missing receipt stays unknown. A known commitment is kept even when its receipt is unavailable.
- Transactions expire 200 blocks after preparation. After expiry, a state read at or after the chain tip decides, because any inclusion was at or before the expiry height. If `entry(from, operation)` (or `registered`) shows the expected effect, the saved transaction is confirmed, even when the node no longer has its receipt. If it shows that the operation did not happen, the saved transaction is deleted, and the user must retry explicitly. This holds even for a known commitment whose receipt is gone: it cannot have succeeded. A failed receipt also allows a new attempt.
- Thruput finalizes blocks with the Stellar Consensus Protocol. Under its quorum assumptions, a committed block is final, and no competing block replaces it, so there is no confirmation count and no reorganization. Futurenet can reset, which removes the whole chain; see below.
- The contract rejects a second entry with the same `(from, operation)` (`OperationUsed`), and `Paid` and `Declined` are final, so these absence checks are meaningful and a retry cannot pay twice.

Setup makes one automatic recheck after five seconds for an unknown outcome or a delayed registration result. Payments make one recheck for a delayed result. A recheck never signs a new transaction. Further recovery needs user action.

Once per page load, before the first read or write, and again after any failed read or write (Futurenet can reset), `verifyDeployment` checks:

- the RPC network hash;
- each contract's deployed code hash, through `getContractDeployment`;
- that PayMVC's `credits()` is the saved token;
- that the token has zero decimals.

Futurenet can reset. Sessions bind to the network hash and PayMVC address, and a mismatch stops signing.

Before it signs a new write, the client checks the contract's rules with view calls, at the wallet's last confirmed height: the recipient of a send or request is registered, a request to approve or decline exists, names this wallet as payer, and is still pending, and a payment has enough credits. A write that fails these checks is never signed. A saved transaction skips them and is reconciled instead.

Failed reads keep the last balance with a stale indicator. Keys stay in browser storage. Web Locks permit one writer tab. Reset removes this session's local access. It cannot cancel transactions or remove chain state.

## 6. Deploy

Both contracts deploy with `thruput deploy`:

```sh
thruput deploy --artifact target/thruput/credits.rv32a --fund 25 --profile futurenet
thruput deploy --artifact target/thruput/paymvc.rv32a --fund 25 \
  --init initialize --init-arg <credits address> --profile futurenet
```

The token deploys uninitialized. PayMVC's initializer initializes it in PayMVC's own deploy transaction. If anyone initializes the token first, PayMVC's deployment fails and nothing is bound. The addresses never need to be predicted.

`npm run deploy` runs these commands and writes the deployment record:

```sh
npm run contracts:build
npm run deploy
```

The script runs the CLI with a private configuration in `.local/futurenet-cli/`. It holds the dedicated deployer key and a profile pinned to the RPC's network hash. Without enough native tokens, the script prints the deployer address and stops before broadcasting. Each CLI result is saved in `.local/futurenet-cli/deployment.json`, so a rerun resumes after the last completed step. After a Futurenet reset, a rerun deploys again, because the old app no longer exists. If the contracts changed on the same network, the script stops: run `npm run deploy -- --replace` to deploy a new app on purpose. If the CLI reports an uncertain outcome, inspect it with `thruput tx show` before rerunning: a new deploy uses a new nonce and address. After both steps, the script checks the record as the app does (network hash, both code hashes through `getContractDeployment`, PayMVC's `credits()`, and zero token decimals), then writes `public/deployment.json`.

For local development, use `npm run local`. It starts the node, then runs `npm run deploy -- --local`, which signs with the private configuration in `.local/local-cli/`. A local chain is disposable, so a local deployment always starts over. The node allows browser calls only from the development server's origin (`--allow-origin`), and the local record points the app at the node directly. Local deployments are not public demos.

## 7. Verification

Install the CLI with `cargo install thruput --version 0.48.1 --locked`, then install its default local runtime, hog-devnode 0.1.37, with `thruput toolchain install`. The runtime needs GLIBC 2.38 or later, for example Ubuntu 24.04, and these shared libraries: jemalloc, snappy, brotli, lz4, zstd, bzip2, and libatomic. On Ubuntu: `sudo apt-get install libjemalloc2 libsnappy1v5 libbrotli1 liblz4-1 libzstd1 libbz2-1.0 libatomic1`. Check with `ldd "$(thruput toolchain which)"`. `rust-toolchain.toml` pins Rust nightly `2026-07-01`. Keep `.cargo/` and the host and guest features together.

```sh
npm run check
npm test
npm run contracts:test
npm run build
npm run test:e2e
npm run test:conformance
```

`npm test` runs the native contract tests and the unit tests in `tests/unit/`. `npm run contracts:test` builds both RV32 artifacts and runs the same contract scenarios against them. Report native and RV32 results separately. Neither needs a node. The first native build downloads the SDK's test executor. Set `HOGD_DOWNLOAD_CACHE_DIR` to keep that download outside `target/`.

[`docs/testing.md`](../../../docs/testing.md#contract-tests) lists the contract cases. `contractTests` in `implementation.json` maps each case to the tests that cover it. It also lists the native tests, which test a Thruput difference: same-block lock conflicts, the allowance in each payment batch, the page size, the deployment binding, and the credits token. For C05, pages are stricter than 50: the return buffer limits `profiles` to 25 addresses and `activity` to 5 entries, so the tests reject limits above those.

Browser tests in `tests/e2e/` run against a local node. Playwright starts `npm run local` and the tests read `public/local.json`; they never contact Futurenet. The canonical scenario runs on desktop and mobile with real transactions. The tests fund each user from the local deployer key. Traces are off to keep keys out of artifacts. `npm run test:conformance` checks deployment records, contract test coverage and evidence.

Public funded acceptance is explicit:

```sh
npm run test:live           # the canonical scenario with chain calls only
npm run test:live:browser   # the canonical scenario in the browser, desktop and mobile
```

Both commands fund new users A and B with 20 native tokens each from the deployer key in `.local/futurenet-cli/`, saving each wallet before funding. A full run (chain plus both viewports) funds six users, so it needs 120 native tokens. Signed transactions are saved before broadcast. `npm run test:live` keeps its sessions and completed steps in `.local/live-<network hash>-<PayMVC address>/`, so a rerun reconciles the saved transactions and continues after the last completed step. `LOCAL=1 npm run test:live` runs the same scenario against the node from `npm run local`.

Each command records its result in `evidence/futurenet.json`, in the format of `../../../conformance/evidence.schema.json`: the deployment, the tested commit, the final balances and activity counts of A and B, and the transaction hashes in scenario order. `npm run test:live` writes the `chain` section and `npm run test:live:browser` one `browser` entry per viewport. A run keeps the other sections if the deployment is the same. Run live tests from a clean working tree: if `git status --porcelain -- . ':!evidence'` shows changes, or the run is local, the result goes to `.local/evidence-<network>.json` instead. `npm run check` validates every file in `evidence/`. Private sessions and signed transactions stay in `.local/`.

## 8. References

- [Thruput documentation](https://www.thruput.network/docs/)
- [Install the CLI](https://www.thruput.network/docs/cli/install/)
- [Deploy and call](https://www.thruput.network/docs/cli/deploy-and-call/)
- [Authorization](https://www.thruput.network/docs/contracts/authorization/)
- [Storage economics](https://www.thruput.network/docs/architecture/storage-economics/)
- [JSON-RPC API](https://www.thruput.network/docs/reference/json-rpc-api/)
