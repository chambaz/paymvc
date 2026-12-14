# Comparing the implementations

All implementations have the same behavior. This page shows where each concept lives and what each platform does differently.

Start at [`frontend/src/app.tsx`](../frontend/src/app.tsx). Follow a click through [`use-demo.ts`](../frontend/src/hooks/use-demo.ts) into the selected implementation's `src/chain/payments.ts`. Read `src/chain/transactions.ts` for signing and recovery, then check how the contract applies the payment. The shared interface lives in `frontend/src/components/`.

The manifest ID names the implementation. The selector ID names the destination. For example, `ethereum-foundry` serves `ethereum`, `base`, `monad` and `robinhood`. See [targets.ts](../targets.ts) for the full mapping and [recovery](recovery.md) for confirmation thresholds.

## Where to look

| Implementation     | Contract                                       | Token                                              | Chain client                            |
| ------------------ | ---------------------------------------------- | -------------------------------------------------- | --------------------------------------- |
| EVM / Foundry      | `contracts/PayMVC.sol`                         | `contracts/DemoCredits.sol` (ERC-20)               | Viem                                    |
| Solana / Anchor    | `programs/paymvc/src/lib.rs`, `state.rs`       | SPL Token mint                                     | Solana Kit, Codama client               |
| Solana / Pinocchio | `programs/paymvc/src/processor.rs`, `state.rs` | SPL Token mint                                     | Solana Kit, Codama client               |
| Stellar / Soroban  | `contracts/paymvc/src/lib.rs`                  | `contracts/credits/src/lib.rs` (SEP-41)            | Stellar SDK                             |
| Sui / Move         | `contracts/sources/paymvc.move`                | `contracts/sources/credits.move` (`Coin<CREDITS>`) | Sui TypeScript SDK (gRPC)               |
| Aptos / Move       | `contracts/sources/paymvc.move`                | `contracts/sources/credits.move` (fungible asset)  | Aptos TypeScript SDK                    |
| Thruput / Rust     | `contracts/paymvc/src/implementation.rs`       | `contracts/credits/src/implementation.rs` (ERC-20) | Thruput TypeScript client, CLI bindings |

## Concepts

Each table has one row per implementation. A chain with several frameworks has one row for each.

### Accounts and payments

| Implementation     | Who is the caller                    | Register and allocate                                              | Pay                                                                | Deduplicate                              |
| ------------------ | ------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ---------------------------------------- |
| EVM / Foundry      | `msg.sender`                         | `register` mints through the token                                 | EIP-2612 permit in the same call, then `transferFrom`              | Mapping from sender and operation ID     |
| Solana / Anchor    | Signer account                       | `register` mints through an SPL CPI                                | Signer-authorized SPL transfer                                     | Entry PDA from sender and operation ID   |
| Solana / Pinocchio | Signer account, checked in code      | `register` mints through an SPL CPI into the owner's token account | Signer-authorized SPL transfer                                     | Entry PDA from sender and operation ID   |
| Stellar / Soroban  | Explicit address with `require_auth` | `register` calls the token's `mint`                                | Token `transfer` under the caller's auth                           | Storage key from sender and operation ID |
| Sui / Move         | `ctx.sender()`                       | `register` mints with the private `TreasuryCap`                    | An exact-value coin from the address balance                       | Table keyed by sender and operation ID   |
| Aptos / Move       | `&signer`                            | `register` mints with the private `MintRef`                        | `primary_fungible_store::transfer` with the signer                 | Table keyed by sender and operation ID   |
| Thruput / Rust     | `get_caller()`                       | `register` mints through the credits contract                      | One wallet transaction: allow the amount, then `send` or `approve` | Map from sender and operation ID         |

### Data and reads

| Implementation     | Directory                               | Activity                                    | Reads                                             |
| ------------------ | --------------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| EVM / Foundry      | Append-only array                       | Per-account index array                     | `view` calls at one block                         |
| Solana / Anchor    | Counter account and pages of 32 owners  | Activity accounts of 32 records per account | Account reads                                     |
| Solana / Pinocchio | Counter account and pages of 32 owners  | Activity accounts of 32 records per account | Account reads                                     |
| Stellar / Soroban  | Counter and numbered persistent entries | Numbered persistent entries per account     | Simulated calls                                   |
| Sui / Move         | Table in the shared `App` object        | Per-profile table                           | View functions in one simulated transaction       |
| Aptos / Move       | Table in the `Directory` resource       | Per-profile table                           | `view` functions                                  |
| Thruput / Rust     | `Vector` in registration order          | Per-account `Vector` of entry keys          | Batched read-only views at a minimum state height |

## Native differences

- **Fees.** EVM pays gas. Base adds a separate L1 data fee; Robinhood includes its L1 cost in gas. Solana pays fees and account rent. Stellar pays fees, reserves, and storage rent. Sui and Aptos pay gas. Thruput reserves gas without burning it, and each contract funds its own storage deposits. Funding budgets are estimates.
- **Authorization.** EVM and Thruput see the immediate caller only, so the token sees PayMVC, not the user, when PayMVC calls it. EVM therefore passes an EIP-2612 permit signature into `send` and `approve`, so the token allowance and the payment happen in one transaction. Thruput sends one wallet transaction that adds the payment amount to PayMVC's allowance and then calls `send` or `approve`, which spends exactly that amount. Stellar's `require_auth` authorizes the user's transfer inside the PayMVC call. Solana, Sui, and Aptos pass the user's signer, account, or coin directly.
- **Storage and concurrency.** Shared ordered data, such as the registration directory, can make concurrent writes conflict. A Solana transaction names its accounts before it is signed, and an account has a fixed size, so the program keeps the directory and each account's activity in pages of 32: transactions prepared from the same count use the same page, and only a write that crosses a page boundary makes one fail. Writes to one account still take turns on its write lock; Solana queues them, it does not fail them. Stellar fixes each transaction's storage footprint at simulation. The next directory slot and an account's next activity slot come from counters, so when another transaction moves the counter first, the write falls outside the footprint and the transaction fails on chain; the client explains this, and the user retries. Thruput merges identical ordinary writes, so one-time changes such as registration use exclusive writes. A Thruput `Vector` push takes an exclusive lock on its length for the block, and each payment pushes to both participants' histories: one entry per account lands per block. The node excludes the others and never retries them, so the client sends the same signed bytes again. Sui writes to the shared `App` object go through consensus in order; Sui runs transactions on different objects in parallel, so one object per account would let payments between other accounts proceed side by side. EVM executes each block in order. Aptos executes a block in parallel (Block-STM) and runs a transaction again when an earlier one in the block wrote data that it read; the result matches block order. Aptos keeps the registration count in its own `Directory` resource, so a registration makes only other registrations run again.
- **Storage lifetime.** Stellar persistent entries have a TTL and can be archived; a later transaction restores the ones it needs. Stellar allowances use temporary storage, which expires. Other chains keep storage until it is deleted.
- **Expiry.** See [transaction recovery](recovery.md#per-chain).
- **Read consistency.** EVM reads the dashboard at one block, Aptos at one ledger version, and Sui reads app state in one simulated transaction (the balance is a separate read). Thruput batches view calls at a minimum state height: the balance and the activity count in one batch, the pages in the next. Solana reads the profile and the token account with one `getMultipleAccounts` call at one slot, then passes that slot as `minContextSlot` to the reads that depend on it. Stellar uses separate reads, which are not one atomic snapshot. Every chain pages activity with an absolute cursor, so a new record never shifts a later page.
- **Frameworks.** Solana has two implementations with the same accounts and client. Anchor checks each account from attributes before the handler runs, and raises some canonical errors as runtime errors. Pinocchio checks the accounts in code: the owner, the discriminator, and identity fields that each account stores. It raises every canonical error itself, uses less than half of the compute units for every instruction on average, and its program is about a tenth of the size.
- **Operation IDs.** Every chain uses a nonzero 32-byte ID. An entry's identity is its sender and operation ID; there is no global entry counter.

## Deployment changes

Each implementation verifies its network and deployment before its first write. Most cache the result for the page load, because the deployed contracts cannot change.

| Implementation     | Checks                                                                                                                                                    | Upgradeable |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| EVM / Foundry      | Chain ID, contract code hash, token address                                                                                                               | No          |
| Solana / Anchor    | Genesis hash, program with no upgrade authority, mint authority, decimals, token program. The deploy script checks the program hash                       | No          |
| Solana / Pinocchio | Genesis hash, program with no upgrade authority, mint authority, decimals, token program. The deploy script checks the program hash                       | No          |
| Stellar / Soroban  | Network passphrase, both WASM hashes, token address, decimals                                                                                             | No          |
| Sui / Move         | Chain identifier, package digest, shared `App` object type, coin registry decimals and deleted metadata cap (the deploy script destroys the `UpgradeCap`) | No          |
| Aptos / Move       | Chain ID, both module hashes, asset metadata address, immutable `paymvc` package in a code object                                                         | No          |
| Thruput / Rust     | Network hash, both contract code hashes, the app's credits address, decimals                                                                              | No          |

The session storage key includes the deployment identity. A new deployment therefore gets new sessions. An RPC-only change keeps them. Solana programs can be upgradeable, so the Solana deployment is deployed with `--final`, and the browser refuses a program that still has an upgrade authority. A new program version gets a new program address.
