# Solana / Anchor

An address-only payments demo using Anchor 1.2.2, Solana Kit 8.6.0, and generated Codama clients. Each session controls one disposable wallet.

Follow a payment from the [shared app](../../../frontend/src/app.tsx) through [the session hook](../../../frontend/src/hooks/use-demo.ts) to [payment construction and verification](src/chain/payments.ts) and [signing and confirmation](src/chain/transactions.ts).

## 1. Run

Use Node 24.21.0, Rust 1.98.1, Anchor 1.2.2, Solana 4.1.2, and platform-tools v1.57. Deployment also needs `solana-verify` 0.4.11 (`cargo install solana-verify --version 0.4.11 --locked`). Run commands from this directory:

```sh
npm --prefix ../../.. ci
npx playwright install chromium
npm run contracts:build
npm run local
```

Local initialization ignores `RPC_URL`. The launcher starts a loopback validator, initializes the mint and directory, and serves the frontend at `http://127.0.0.1:5176`. Click **Create demo wallet**, then fund its address:

```sh
solana airdrop 1 WALLET_ADDRESS --url http://127.0.0.1:8899
```

Click **Start demo** to register and receive 100 credits. Use a separate browser profile for a second user. Setup creates no other users or activity. Restarting the local validator changes its genesis hash and requires a fresh browser session.

`npm run dev` serves the Devnet frontend at port 5175. Public demos never fall back to a local validator.

The selector links every implementation. Override each link with its variable, for example `VITE_ETHEREUM_URL` or `VITE_SOLANA_ANCHOR_URL`. See [names](../../../docs/adding-an-implementation.md#names). Each origin keeps its own wallet and theme preference.

## 2. Architecture

The Anchor program is in `programs/paymvc/`. `npm run contracts:build` builds it and generates `idl/paymvc.json` and the Codama client in `src/chain/generated/`. Do not edit generated files.

- `src/chain/config.ts`: deployment record, RPC client, program addresses, SOL formatting.
- `src/chain/session.ts`: one Ed25519 seed, deployment-bound storage, intent validation, exact amounts.
- `src/chain/transactions.ts`: native Kit transaction construction and signing, saved signed bytes, signature reconciliation, and expiry checks.
- `src/chain/payments.ts`: explicit program accounts, registration, directory, payments, token balances, and activity reads.
- `../../../frontend/src/app.tsx`: maps chain data to the shared view.

### Program interface

| Instruction | Arguments                  | Rules                                                                                                 |
| ----------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `register`  | none                       | The signer registers itself. Creates its profile and directory entry, and mints 100 credits.          |
| `send`      | `to, amount, operation`    | The signer pays `to`. Creates a Paid Transfer entry and moves the tokens in the same instruction.     |
| `request`   | `payer, amount, operation` | The signer asks `payer` for credits. Creates a Pending Request entry. Reserves no funds.              |
| `approve`   | `from, operation`          | Only `entry.to`, only Pending. Transfers `amount` to `from` and marks Paid.                           |
| `decline`   | `from, operation`          | Only `entry.to`, only Pending. Marks Declined. Takes only the payer and the entry: no token accounts. |

`Entry { from, to, operation, amount, kind, state }` lives at the PDA `["entry", from, operation]`. `Kind` is `Transfer | Request` and `State` is `Pending | Paid | Declined`.

The profile holds its owner and activity count. Registration atomically creates the profile and the associated token account when needed, writes the owner into the directory, mints 100 credits, and increments the directory count.

The directory has a count account and directory accounts `["members", page]` of 32 owners each. Index `i` is in page `i / 32`, at position `i % 32`, and never moves. A registration creates the page that holds its index when it does not exist yet (`init_if_needed`). The client reads at most six owners to show five other users, omitting self. Registration order is stable.

The instructions emit `Registered`, `Created`, and `Resolved` events with `emit_cpi!`: the program calls itself with the event as instruction data, so an indexer reads it from the transaction's inner instructions. Log-based `emit!` would be cheaper, but an RPC can truncate logs. `Resolved` names the requester and the payer. The app reads accounts, not events.

Each participant has activity accounts `["activity", owner, page]` of 32 records each. Record `i` is in page `i / 32`, at position `i % 32`, and points to an entry. A payment creates the page that holds a participant's next record when it does not exist yet (`init_if_needed`). The client reads activity with an absolute cursor: a read holds the records with index < `before`, newest first, at most 50. It starts with `before = activity_count`. A new record gets a higher index, so it never shifts a later read. Requests update their original entry, so a paid request keeps its position.

**Concurrency.** A transaction names every account it uses before it is signed, and an account has a fixed size. So the client chooses the directory and activity pages from the counts it read before signing. A page keeps the next record's address the same for 32 records: registrations or payments prepared from the same count land in the same page. Only a concurrent write that crosses a page boundary makes a prepared transaction fail, because its next record then belongs to the next page. Pages do not make writes run in parallel. Every payment writes both participants' profiles, and every registration writes the directory count, so those transactions take turns on the account's write lock; Solana queues them, it does not fail them.

Before signing, the client simulates the transaction. A stale page fails there, and nothing is signed. If the page moves between simulation and inclusion, the transaction lands as a confirmed failure. It does not allocate credits, add membership, or move funds, and it clears the saved transaction. The client reads the failure's error code and says that another transaction changed the same data first. Explicit retry reads the current counts and signs a new transaction.

The two 1 KB activity accounts in `send` and `request` are boxed, so the instruction stays within the 4 KB stack frame. `npm run contracts:build` fails if any function exceeds it, because `anchor build` only prints that error.

### Native differences from the canonical interface

- **Reads are account reads.** Solana programs do not return data to clients. The client reads the profile, directory, activity, and entry accounts directly. `registered`, `profile_count`, `profiles`, `entry`, `activity_count`, and `activity` are account reads in `src/chain/payments.ts`. `entry(from, operation)` is a fetch of the entry PDA that may not exist.
- **Accounts are explicit.** Each instruction lists the accounts it reads or writes. The client passes the activity accounts, because their addresses depend on the current activity counts. The generated client derives the other accounts from the arguments.
- **Some errors come from the account runtime.** The program raises `InvalidParticipants`, `InvalidAmount`, `InvalidOperation`, `Unauthorized`, and `NotPending`. The other canonical errors are native:

  | Canonical error   | Solana error                          | Cause                                                                         |
  | ----------------- | ------------------------------------- | ----------------------------------------------------------------------------- |
  | AlreadyRegistered | System `AccountAlreadyInUse` (0)      | `init` on an existing profile                                                 |
  | OperationUsed     | System `AccountAlreadyInUse` (0)      | `init` on an existing entry                                                   |
  | NotRegistered     | Anchor `AccountNotInitialized` (3012) | A missing profile account                                                     |
  | NotFound          | Anchor `AccountNotInitialized` (3012) | A missing entry account                                                       |
  | InvalidPage       | none                                  | There is no read instruction. The client limits each read to 1 to 50 records. |

  The client maps these codes, Anchor's `ConstraintSeeds` (2006) for a stale page, and SPL Token's `InsufficientFunds` (1) to messages, using the error constants of the generated client.

- **`approve` and `decline` take `from` and `operation`** to derive the entry address, and to name the requester in the `Resolved` event.

### Tools this reference does not use

- **Token-2022.** SPL Token has every feature the app needs and costs about 100 compute units per transfer. Token-2022 metadata would let wallets name the token, at the cost of more compute and larger accounts.
- **Address lookup tables.** A `send` that creates the receiver's token account uses 16 accounts, well inside the transaction size limit.
- **Durable nonces.** They remove blockhash expiry, which the recovery proof relies on. Proving that a nonce transaction cannot land would need an extra nonce advance.
- **Zero-copy accounts.** They would save some compute on the 1 KB pages, at the cost of readability.
- **Pinocchio.** A framework-free program uses far fewer compute units. [Solana / Pinocchio](../pinocchio/README.md) is the same app without a framework.

## 3. Token model

Demo credits are a standard SPL Token mint with zero decimals. The app shows and spends only the balance of the user's associated token account for this mint. Other token accounts do not count. An empty system account at a reserved address holds no credits and does not block account creation.

- The mint and its mint authority are program-derived addresses. Only the program mints, and only at registration.
- The mint has no freeze authority.
- There is no administrator mint or debit instruction.
- `send` and `approve` move credits with `transfer_checked`, signed by the payer. `decline` does not touch token accounts.
- A user can close an empty token account outside the app. Before `send` and `approve`, the client adds the associated token program's idempotent create instruction even if the receiver already has an account, so a payment to that user still lands. The payer pays its rent.
- External SPL transfers, including to unregistered accounts, change the real balance without adding app activity.

Once per page load, before the first operation, the client checks the mint owner, decimals, mint authority, and missing freeze authority.

## 4. Funding

Fund the displayed address with Devnet SOL through the linked faucet before registration. Faucets may require sign-in or impose limits.

The funding estimate includes rent for the profile, token account, and a directory page (the registration at each 32nd index creates the page and pays its rent), rent for eight entries and two activity accounts, and fees. It is at least 0.05 SOL. The wallet is saved before funding or transactions start. Before it signs a payment, the client checks that the wallet can pay the fee and the rent of the accounts that the payment creates. If not, it asks for more SOL and signs nothing.

Before signing, the client simulates each transaction and sets its compute unit limit to the simulated use plus 10% (`SetComputeUnitLimit` from `@solana-program/compute-budget`). The simulation waits for a node at or after the blockhash slot, which must cover all account reads used to build the instructions, so a lagging node cannot fail it. If the simulation fails because an earlier attempt already made the change, the client reads the state at the simulation's slot and reports the earlier success. Without it, a transaction requests 200,000 units per instruction; a smaller request is easier to schedule. Transactions set no priority fee: Devnet does not need one. On mainnet, add `SetComputeUnitPrice` from `getRecentPrioritizationFees`. Measured use: `register` about 56,000 units, `send` 54,000, `request` 34,000, `approve` 23,000, and `decline` 7,000. Most of it is Anchor deriving the PDA and associated token addresses that the account constraints check; SPL token transfers cost about 100 units since p-token. `tests/payments.rs` checks that each instruction stays well below its bound.

## 5. Confirmation and recovery

The general policy is in [transaction recovery](../../../docs/recovery.md).

- Signed bytes, the signature, and `lastValidBlockHeight` are saved before broadcast.
- Confirmation requires the expected program state at `confirmed` commitment. When signature status is available, the read must cover its confirmation slot. A matching permanent operation account can prove success even when the node has pruned the signature.
- Retry checks the original signature and may rebroadcast the same bytes.
- The client polls the signature status every 2 s and rebroadcasts the saved bytes at most every 5 s. A failed read is not proof of anything: the client keeps waiting for up to 120 s, then reports an unknown outcome. A blockhash lives about 150 blocks, 60 to 90 s, and finalization trails by about 13 s, so the wait usually outlasts a proof of expiry.
- **Reorganizations.** `confirmed` means that a supermajority of stake voted for the block (optimistic confirmation). No optimistically confirmed block has been rolled back on Solana, but it is not finality; `finalized` is about 13 s later. The app reports success at `confirmed`, reads the expected state at that slot, and then removes the saved transaction. If a confirmed block were abandoned, a payment that the app had reported would disappear, and nothing saved would show it. Keeping the record until `finalized` would close that gap, at the cost of a slower confirmation.
- The public devnet RPC limits requests per IP address. Every RPC client retries an HTTP 429 or 503 response up to four times. It waits for `Retry-After` when the response has it, up to 15 s, otherwise 1, 2, 4, and 8 s. Browsers cannot read devnet's `Retry-After`, so this fallback (15 s in total) must outlast devnet's 10 s block.
- The client and initializer read finalized height and slot together with `getEpochInfo`. After the last valid height, retry requires missing signature history and an absent effect at or after that slot. A matching entry, request resolution, profile or mint survives pruned history. A failed read leaves the outcome unknown. Recheck uses the saved bytes. A confirmed failure or proven expiry allows an explicit retry.
- After confirmation, the client reads the expected state with `minContextSlot` set to the confirmation slot, so a lagging node cannot hide it.
- Permanent entry PDAs from `(from, operation)` prevent duplicate payments. Retry reconciliation fetches the same PDA. If a new attempt lands as a failure because an earlier attempt already created the entry or resolved the request, the client reads the entry from that slot and reports the earlier success.

Setup makes one automatic recheck after five seconds for an unknown outcome or a delayed registration result. Interactive operations make one recheck for delayed application state. Further recovery needs user action.

Failed reads keep the last balance with a stale indicator. The client reads the profile and the token account with one `getMultipleAccounts` call, which is one snapshot at one slot. Reads that depend on it, such as activity pages and their entries, or directory pages after the count, pass that slot as `minContextSlot`, so a lagging node refuses them instead of answering from older state. Activity reads use `confirmed` commitment in batches of at most 50.

The network genesis hash, the program, and the mint settings are verified once per page load, before the first operation. The program must be owned by the upgradeable loader with no upgrade authority, so it cannot change under existing sessions; only a local deployment may use the all-zero authority that a local validator stores. Sessions bind to the genesis hash and program address. A new program version needs a new program address.

The browser does not download the program to hash it. The deploy script checks that the deployed program hashes like the local build (`solana-verify`), and the record keeps that `programHash`. Anyone can compare it with `solana-verify get-program-hash <program>`.

Keys stay in browser storage and local signing inputs. Web Locks permit one writer tab. Reset removes this session's local access. It cannot cancel transactions or remove chain state. Signing keys never belong in logs, URLs, APIs, commits, or test artifacts.

## 6. Deploy

```sh
solana program deploy target/deploy/paymvc.so --program-id .local/paymvc-program.json \
  --buffer .local/paymvc-buffer.json --use-tpu-client --final \
  --commitment confirmed --with-compute-unit-price 1000 \
  --url https://api.devnet.solana.com --keypair .local/deployer.json
```

`npm run deploy` runs that command, then `scripts/initialize.ts`. Run `npm run contracts:build` first.

- Builds use the declared program ID without its private key. The deployment needs the matching key in `.local/paymvc-program.json`.
- To replace a different recorded program, run `npm run deploy -- --replace`. For a new program, generate a key with `solana-keygen new --outfile .local/paymvc-program.json`. Put its address in `declare_id!` and `Anchor.toml`, then rebuild. A new program ID gives every browser a new session.
- `--final` removes the upgrade authority. The program can never change, and the browser refuses a program that still has an authority. Local validators load the program the same way.
- The deploy script uses `.local/deployer.json` and the buffer key `.local/paymvc-buffer.json`. It prints the deployer address and balance. Rent is (bytes + 128) × the network's rate per byte, which `solana rent` shows: 2,575 lamports on Devnet at the time of writing. For the 312 KB program, the buffer and the program data need about 0.82 SOL each, so the deployer needs about 1.7 SOL plus fees. The buffer rent returns after deployment.
- If an upload stops, rerun. The CLI resumes into the same buffer. If the program is already deployed, a rerun skips the upload and continues with initialization.
- The CLI reads the endpoint and the deployer key path from `.local/solana-cli.yml`, mode 0600, so the endpoint never appears on a command line.
- After the upload, the script compares `solana-verify get-program-hash` for the deployed program with `solana-verify get-executable-hash` for the local build, and stops if they differ. This check reads the public Devnet endpoint, because `solana-verify` takes the endpoint on its command line.
- Initialization signs with the deployer key, saves the signed bytes before broadcast, and reconciles them on rerun. Like the browser, it treats a missing transaction as expired only when the lookup comes from a node at or after the finalized slot. It writes the verified configuration, with the program hash, to `public/deployment.json`.
- `RPC_URL` selects the Devnet endpoint that the deploy scripts use, for example a keyed provider. It never goes in the deployment record, which always has the public Devnet URL. Keep all keys private.

## 7. Verification

Install the test browser with `npx playwright install chromium`.

```sh
npm run check
npm test
npm run build
npm run test:e2e
npm run test:conformance
cargo clippy --all-targets --all-features --locked -- -D warnings
```

Build the program before tests. The contract tests in `programs/paymvc/tests/payments.rs` run the actual SBPF program in LiteSVM. [docs/testing.md](../../../docs/testing.md#contract-tests) lists the contract cases, and `contractTests` in `implementation.json` maps each case to its tests. Case C05 is excluded, because the program has no paged read. The client reads the directory and activity accounts directly, so no instruction takes a limit. The native tests cover the mint settings, a second initialization, substituted profiles, mints, and token accounts with their exact errors, directory and activity pages under concurrent writes, a closed token account, and the compute units of each instruction. The tests do not check the events. Unit tests are in `tests/unit/`. Browser tests in `tests/e2e/` use real validator transactions and independent A/B sessions. Run browser suites one at a time. Traces and videos are off to keep keys out of artifacts. Local tests do not prove public-testnet acceptance.

`npm run test:conformance` checks deployment records, contract test coverage and evidence. Production code never imports sibling implementations.

### Live evidence

The live commands run the shared scenario on Solana devnet with two new users, A and B. Each pass ends at 85 and 115 credits with four activity rows per user.

```sh
npm run test:live          # the scenario through the chain module
npm run test:live:browser  # the scenario in the browser, desktop and mobile
```

- The deployer in `.local/deployer.json` funds each user with the app's funding budget (0.05 SOL). A full run (chain and two viewports) creates six users and needs about 0.3 SOL plus fees.
- The commands write `evidence/devnet.json` in the format of `../../../conformance/evidence.schema.json`. `test:live` replaces `chain`. `test:live:browser` replaces `browser`. A command keeps the other section only while the deployment is the same.
- Each chain run creates fresh wallets in `.local/runs/<id>/`. To resume an interrupted run on the same clean revision and deployment, use `RESUME_RUN=<id> npm run test:live`. Local runs and repository changes outside `implementations/*/*/evidence/*.json` keep evidence private.
- `LOCAL=1` runs against `npm run local` and writes `.local/evidence-localnet.json`. Start `npm run local` before `LOCAL=1 npm run test:live`. The browser command starts it if it is not running.
- Private sessions and signed transactions stay in `.local`. Evidence holds no keys, signed transactions, or browser profiles. `npm run check` validates every evidence file.

## 8. References

- [Anchor account constraints](https://www.anchor-lang.com/docs/references/account-constraints)
- [Solana Kit](https://www.solanakit.com/)
- [SPL Token](https://www.solana-program.com/docs/token)
- [Codama](https://github.com/codama-idl/codama)
- [LiteSVM](https://www.litesvm.com/)
