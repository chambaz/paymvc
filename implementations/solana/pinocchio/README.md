# Solana / Pinocchio

An address-only payments demo using Pinocchio 0.12, Solana Kit 8.6.0, and a Codama client generated from the program source. Each session controls one disposable wallet.

This is the same app as [Solana / Anchor](../anchor/README.md), with the same accounts and the same client. The program is written without a framework. Compare the two to see what Anchor does for a program, and what that costs.

Follow a payment from the [shared app](../../../frontend/src/app.tsx) through [the session hook](../../../frontend/src/hooks/use-demo.ts) to [payment construction and verification](src/chain/payments.ts) and [signing and confirmation](src/chain/transactions.ts).

## 1. Run

Use Node 24.21.0, Rust 1.98.1, Solana 4.1.2, and platform-tools v1.57. Deployment also needs `solana-verify` 0.4.11 (`cargo install solana-verify --version 0.4.11 --locked`). Run commands from this directory:

```sh
npm --prefix ../../.. ci
npx playwright install chromium
npm run contracts:build
npm run local
```

Local initialization ignores `RPC_URL`. The launcher starts a loopback validator, initializes the mint and directory, and serves the frontend at `http://127.0.0.1:5192`. Click **Create demo wallet**, then fund its address:

```sh
solana airdrop 1 WALLET_ADDRESS --url http://127.0.0.1:8899
```

Click **Start demo** to register and receive 100 credits. Use a separate browser profile for a second user. Setup creates no other users or activity. Restarting the local validator changes its genesis hash and requires a fresh browser session.

`npm run dev` serves the Devnet frontend at port 5191. Public demos never fall back to a local validator.

The selector links every implementation. Override each link with its variable, for example `VITE_ETHEREUM_URL` or `VITE_SOLANA_PINOCCHIO_URL`. See [names](../../../docs/adding-an-implementation.md#names). Each origin keeps its own wallet and theme preference.

## 2. Architecture

The program is in `programs/paymvc/`:

- `lib.rs`: the program address, the fixed addresses, the entrypoint, and the instruction dispatch.
- `state.rs`: the account layouts.
- `instructions.rs`: the instruction interface for the IDL, and the argument parsers.
- `processor.rs`: the instruction handlers and every account check.
- `error.rs`: the canonical errors.

`npm run contracts:build` builds the program, writes `idl/paymvc.json` with `tools/idl`, and renders the Codama client in `src/chain/generated/`. The IDL comes from Codama attributes in the program source (`#[derive(CodamaAccount)]`, `#[codama(...)]`). For the IDL, the program depends only on `codama-macros`, so the attributes add nothing to the binary. Do not edit generated files.

- `src/chain/config.ts`: deployment record, RPC client, program addresses, SOL formatting.
- `src/chain/session.ts`: one Ed25519 seed, deployment-bound storage, intent validation, exact amounts.
- `src/chain/transactions.ts`: native Kit transaction construction and signing, saved signed bytes, signature reconciliation, and expiry checks.
- `src/chain/payments.ts`: explicit program accounts, registration, directory, payments, token balances, and activity reads.
- `../../../frontend/src/app.tsx`: maps chain data to the shared view.

### Program interface

| Instruction | Arguments                  | Rules                                                                                                 |
| ----------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `register`  | none                       | The signer registers itself. Creates its profile and directory entry, and mints 100 credits.          |
| `send`      | `to, amount, operation`    | The signer pays `to`. Creates a Paid Transfer entry and moves the credits in the same instruction.    |
| `request`   | `payer, amount, operation` | The signer asks `payer` for credits. Creates a Pending Request entry. Reserves no funds.              |
| `approve`   | `from, operation`          | Only `entry.to`, only Pending. Transfers `amount` to `from` and marks Paid.                           |
| `decline`   | `from, operation`          | Only `entry.to`, only Pending. Marks Declined. Takes only the payer and the entry: no token accounts. |

Instruction data is a 1-byte discriminator, then fixed arguments. `Entry { from, to, operation, amount, kind, state }` lives at the PDA `["entry", from, operation]`. `Kind` is `Transfer | Request` and `State` is `Pending | Paid | Declined`.

The accounts and seeds are the same as Anchor's: a profile per owner, a directory count, directory pages `["members", page]` of 32 owners, and activity pages `["activity", owner, page]` of 32 records. Index `i` is in page `i / 32`, at position `i % 32`, and never moves. A registration or payment creates the page that holds its index when it does not exist yet. The client reads activity with an absolute cursor, at most 50 records at a time, starting with `before = activity_count`. Requests update their original entry, so a paid request keeps its position.

**Concurrency** is the same as Anchor's. A transaction names every account before it is signed, so the client chooses the pages from the counts it read. Only a concurrent write that crosses a page boundary makes a prepared transaction fail. The client simulates first, so a stale page usually fails before anything is signed. A stale page that lands fails with `InvalidSeeds`, changes nothing, and clears the saved transaction. Every payment writes both participants' profiles, so those transactions take turns on the profile's write lock; Solana queues them, it does not fail them.

### Account layouts

Each account starts with a 1-byte discriminator, then fixed `#[repr(C)]` fields. Numbers are little-endian byte arrays, so every field has alignment 1. The program reads and writes account data in place, without copies or deserialization. The 1 KB pages need no `Box`.

| Account   | Size (bytes) | Fields                                                  |
| --------- | -----------: | ------------------------------------------------------- |
| Directory |            9 | discriminator, count                                    |
| Profile   |           41 | discriminator, owner, activity count                    |
| Members   |        1,033 | discriminator, page, 32 owners                          |
| Entry     |          107 | discriminator, from, to, operation, amount, kind, state |
| Activity  |        1,065 | discriminator, owner, page, 32 entry addresses          |

Each account stores its own identity: the profile its owner, an activity page its owner and page number, a directory page its page number, and an entry its sender and operation ID.

### Account checks

Anchor checks the accounts from attributes before the handler runs. Here, `processor.rs` checks them itself:

1. **Signers.** Each write checks that the payer or owner signed. The runtime checks writable flags.
2. **Program accounts.** The owner and the discriminator prove that the program wrote the data. The stored identity fields prove which account it is: for example, `send` checks that the sender's profile names the sender, and that each activity page names the right owner and page. The program never derives an existing program account's address again, which saves the hashing that Anchor's `seeds` constraints do.
3. **New accounts.** The address must be the PDA of its seeds with the canonical bump (`find_program_address`). This makes the address unique. A lower bump would give a second valid address for the same seeds, and so a second profile and a second allocation for one owner.
4. **Pre-funded addresses.** Anyone can send lamports to an address before the program creates the account there. The program creates accounts with `CreateAccountAllowPrefund` (SIMD-0312), so a funded address cannot block a registration or a payment.
5. **Token accounts.** The token program owns them, they hold the demo mint, and they belong to the expected owner. An account that receives credits must also be the owner's associated token account: anyone can create another token account for the same owner, and credits paid there would not show in the app. A payer can pay from any of its own accounts. The program uses `Transfer`, not `TransferChecked`: the token program already rejects two different mints, so the payment needs no mint account.
6. **Fixed addresses.** The directory, the mint, and the mint authority are constants, derived at compile time from their canonical bumps. A test checks each bump against `find_program_address`.

### Native differences from the canonical interface

- **Reads are account reads.** Solana programs do not return data to clients. The client reads the profile, directory, activity, and entry accounts directly. `registered`, `profile_count`, `profiles`, `entry`, `activity_count`, and `activity` are account reads in `src/chain/payments.ts`. `entry(from, operation)` is a fetch of the entry PDA that may not exist.
- **Accounts are explicit.** Each instruction lists the accounts it reads or writes. The client passes the activity pages and the token accounts. The generated client derives the profiles, the entry, and the directory from the arguments.
- **The client creates the credit account.** `register` mints into a token account of the demo mint that the owner owns. The client adds the associated token program's idempotent create instruction before `register`, in the same transaction, so registration stays atomic.
- **All errors are the program's own.** The program raises the nine canonical errors that apply, with codes from 6000. Codes that start at 6000 cannot be confused with the small codes of SPL Token and the System Program, which a CPI failure reports at the same instruction. `InvalidPage` is absent: there is no read instruction, and the client limits each read to 1 to 50 records. A stale page is the built-in `InvalidSeeds`.
- **`register` accepts any credit account of the owner.** This is a choice in this program, not a Pinocchio limit: one `receiving_credits` call would match Anchor. It mints into any demo-mint token account that the owner owns; Anchor requires the associated token account. Only the owner signs `register`, and the client always passes the associated token account. Payments must reach the recipient's associated token account.
- **Errors name the slot, not the cause.** `InvalidSeeds` means that an account is not the one the instruction needs: a stale page, another owner's profile or entry, a recipient account that is not the associated token account, or a wrong fixed address. Any wrong account in a profile slot gives `NotRegistered`, and in the entry slot `NotFound`. This client derives all these accounts itself, so in practice only a stale page reaches its `InvalidSeeds` message.
- **`approve` and `decline` take `from` and `operation`.** The program checks that the entry's stored sender and operation ID match them.

### Compute units

`tests/payments.rs` measures each instruction with fixed keys and checks it against an upper bound. These are its numbers; run `cargo test instructions_stay_well_below -- --nocapture` to print them:

| Instruction | Pinocchio | Anchor | Notes                                                                                         |
| ----------- | --------: | -----: | --------------------------------------------------------------------------------------------- |
| `register`  |    10,448 | 56,000 | Anchor also creates the credit account inside `register`                                      |
| `send`      |    21,060 | 54,000 | Creates the entry and both participants' first activity pages; checks the recipient's account |
| `request`   |     9,426 | 34,000 | Creates the entry. The test's second request, with another operation ID, uses 3,426           |
| `approve`   |     5,964 | 23,000 | Checks the requester's associated token address                                               |
| `decline`   |       178 |  7,000 |                                                                                               |

Other keys give other numbers: over random keys, `register` averages about 6,000, `request` about 5,000, and `approve` about 4,000.

Most of the cost is the search for canonical bumps: each new account, and each check of a receiving associated token address, tries bumps at about 1,500 units per try, so the numbers vary with each key. The rest is the CPIs to the System and Token programs. The program binary is 32 KB, against Anchor's 312 KB, so its deployment pays about a tenth of the rent.

### Tools this reference does not use

- **Events.** The app reads accounts, and the specification does not require events. Anchor's version emits self-CPI events for indexers; this one emits none.
- **Caller-supplied bumps.** The program could take each bump from the client and check that every higher bump is on the curve. That saves about 1,500 units per try, but it needs more code than the search it replaces.
- **Token-2022, address lookup tables, and durable nonces.** As in the [Anchor version](../anchor/README.md#tools-this-reference-does-not-use).

## 3. Token model

Demo credits are a standard SPL Token mint with zero decimals. The app shows and spends only the balance of the user's associated token account for this mint. Other token accounts do not count. An empty system account at a reserved address holds no credits and does not block account creation.

- The mint and its mint authority are program-derived addresses. Only the program mints, and only at registration.
- The mint has no freeze authority.
- There is no administrator mint or debit instruction.
- `send` and `approve` move credits with `Transfer`, signed by the payer. `decline` does not touch token accounts.
- A user can close an empty token account outside the app. Before `send` and `approve`, the client adds the associated token program's idempotent create instruction even if the receiver already has an account, so a payment to that user still lands. The payer pays its rent.
- External SPL transfers, including to unregistered accounts, change the real balance without adding app activity.

Once per page load, before the first operation, the client checks the mint owner, decimals, mint authority, and missing freeze authority.

## 4. Funding

Fund the displayed address with Devnet SOL through the linked faucet before registration. Faucets may require sign-in or impose limits.

The funding estimate includes rent for the profile, token account, and a directory page (the registration at each 32nd index creates the page and pays its rent), rent for eight entries and two activity accounts, and fees. It is at least 0.05 SOL. The wallet is saved before funding or transactions start. Before it signs a payment, the client checks that the wallet can pay the fee and the rent of the accounts that the payment creates. If not, it asks for more SOL and signs nothing.

Before signing, the client simulates each transaction and sets its compute unit limit to the simulated use plus 10% (`SetComputeUnitLimit` from `@solana-program/compute-budget`). The simulation waits for a node at or after the blockhash slot, which must cover all account reads used to build the instructions, so a lagging node cannot fail it. If the simulation fails because an earlier attempt already made the change, the client reads the state at the simulation's slot and reports the earlier success. Transactions set no priority fee: Devnet does not need one. On mainnet, add `SetComputeUnitPrice` from `getRecentPrioritizationFees`.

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
- Permanent entry PDAs from `(from, operation)` prevent duplicate payments. Retry reconciliation fetches the same PDA. If a new attempt fails because an earlier attempt already created the entry (`OperationUsed`) or resolved the request (`NotPending`), the client reads the entry from that slot and reports the earlier success.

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

`npm run deploy` runs an equivalent command, which reads the endpoint and key from `.local/solana-cli.yml`, then `scripts/initialize.ts`. Run `npm run contracts:build` first.

- Builds use the declared program ID without its private key. The deployment needs the matching key in `.local/paymvc-program.json`.
- To replace a different recorded program, run `npm run deploy -- --replace`. For a new program, generate a key with `solana-keygen new --outfile .local/paymvc-program.json`. Put its address in `declare_id!` in `programs/paymvc/src/lib.rs`, update the three bumps there until `fixed_addresses_use_their_canonical_bumps` passes, and rebuild. A new program ID gives every browser a new session.
- `--final` removes the upgrade authority. The program can never change, and the browser refuses a program that still has an authority. Local validators load the program the same way.
- The deploy script uses `.local/deployer.json` and the buffer key `.local/paymvc-buffer.json`. It prints the deployer address and balance. Rent is (bytes + 128) × the network's rate per byte, which `solana rent` shows: 2,575 lamports on Devnet at the time of writing. The Devnet deployment of the 32 KB program cost about 0.085 SOL in total. The buffer rent returns after deployment.
- If an upload stops, rerun. The CLI resumes into the same buffer. If the program is already deployed, a rerun skips the upload and continues with initialization.
- The CLI reads the endpoint and the deployer key path from `.local/solana-cli.yml`, mode 0600, so the endpoint never appears on a command line.
- After the upload, the script compares `solana-verify get-program-hash` for the deployed program with `solana-verify get-executable-hash` for the local build, and stops if they differ.
- Initialization signs with the deployer key, saves the signed bytes before broadcast, and reconciles them on rerun. It writes the verified configuration, with the program hash, to `public/deployment.json`.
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

Build the program before tests. The contract tests in `programs/paymvc/tests/payments.rs` run the actual SBF program in LiteSVM. [docs/testing.md](../../../docs/testing.md#contract-tests) lists the contract cases, and `contractTests` in `implementation.json` maps each case to its tests. Case C05 is excluded, because the program has no paged read. The client reads the directory and activity accounts directly, so no instruction takes a limit. The native tests cover the mint settings, a second initialization, the checks that the program writes itself (canonical bumps, pre-funded addresses, accounts of the wrong type or owner, substituted profiles, pages, entries, mints, and token accounts, delegated token accounts, and one account passed twice), directory and activity pages under concurrent writes, a closed token account, and the compute units of each instruction. Unit tests are in `tests/unit/`. Browser tests in `tests/e2e/` use real validator transactions and independent A/B sessions. Run browser suites one at a time. Traces and videos are off to keep keys out of artifacts. Local tests do not prove public-testnet acceptance.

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

- [Pinocchio](https://github.com/anza-xyz/pinocchio)
- [Codama for Rust](https://github.com/codama-idl/codama-rs)
- [SIMD-0312: CreateAccountAllowPrefund](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0312-create-account-allow-prefund.md)
- [Solana Kit](https://www.solanakit.com/)
- [SPL Token](https://www.solana-program.com/docs/token)
- [LiteSVM](https://www.litesvm.com/)
