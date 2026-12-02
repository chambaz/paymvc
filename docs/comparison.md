# Comparing the implementations

All implementations have the same behavior. This page shows where each concept lives and what each platform does differently.

To read one implementation, start with `src/app.tsx`, follow `src/hooks/use-demo.ts` into `src/chain/payments.ts`, then read the contract. `src/chain/transactions.ts` shows signing and recovery. `src/components/` is the interface and contains no chain code.

## Where to look

|                   | Contract                                 | Token                                              | Chain client                            |
| ----------------- | ---------------------------------------- | -------------------------------------------------- | --------------------------------------- |
| EVM / Foundry     | `contracts/PayMVC.sol`                   | `contracts/DemoCredits.sol` (ERC-20)               | Viem                                    |
| Solana / Anchor   | `programs/paymvc/src/lib.rs`, `state.rs` | SPL Token mint                                     | Solana Kit, Codama client               |
| Stellar / Soroban | `contracts/paymvc/src/lib.rs`            | `contracts/credits/src/lib.rs` (SEP-41)            | Stellar SDK                             |
| Sui / Move        | `contracts/sources/paymvc.move`          | `contracts/sources/credits.move` (`Coin<CREDITS>`) | Sui TypeScript SDK (gRPC)               |
| Aptos / Move      | `contracts/sources/paymvc.move`          | `contracts/sources/credits.move` (fungible asset)  | Aptos TypeScript SDK                    |
| Thruput / Rust    | `contracts/paymvc/src/implementation.rs` | `contracts/credits/src/implementation.rs` (ERC-20) | Thruput TypeScript client, CLI bindings |

## Concepts

| Concept               | EVM                                                   | Solana                                      | Stellar                                  | Sui                                             | Aptos                                              | Thruput                                                            |
| --------------------- | ----------------------------------------------------- | ------------------------------------------- | ---------------------------------------- | ----------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------ |
| Who is the caller     | `msg.sender`                                          | Signer account                              | Explicit address with `require_auth`     | `ctx.sender()`                                  | `&signer`                                          | `get_caller()`                                                     |
| Register and allocate | `register` mints through the token                    | `register` mints through an SPL CPI         | `register` calls the token's `mint`      | `register` mints with the private `TreasuryCap` | `register` mints with the private `MintRef`        | `register` mints through the credits contract                      |
| Pay                   | EIP-2612 permit in the same call, then `transferFrom` | Signer-authorized SPL transfer              | Token `transfer` under the caller's auth | An exact-value coin from the address balance    | `primary_fungible_store::transfer` with the signer | One wallet transaction: allow the amount, then `send` or `approve` |
| Deduplicate           | Mapping from sender and operation ID                  | Entry PDA from sender and operation ID      | Storage key from sender and operation ID | Table keyed by sender and operation ID          | Table keyed by sender and operation ID             | Map from sender and operation ID                                   |
| Directory             | Append-only array                                     | Counter account and pages of 32 owners      | Counter and numbered persistent entries  | Table in the shared `App` object                | Table in the `Directory` resource                  | `Vector` in registration order                                     |
| Activity              | Per-account index array                               | Activity accounts of 32 records per account | Numbered persistent entries per account  | Per-profile table                               | Per-profile table                                  | Per-account `Vector` of entry keys                                 |
| Reads                 | `view` calls at one block                             | Account reads                               | Simulated calls                          | View functions in one simulated transaction     | `view` functions                                   | Batched read-only views at a minimum state height                  |

## Native differences

- **Fees.** EVM pays gas. Base adds a separate L1 data fee; Robinhood includes its L1 cost in gas. Solana pays fees and account rent. Stellar pays fees, reserves, and storage rent. Sui and Aptos pay gas. Thruput reserves gas without burning it, and each contract funds its own storage deposits. Funding budgets are estimates.
- **Authorization.** EVM and Thruput see the immediate caller only, so the token sees PayMVC, not the user, when PayMVC calls it. EVM therefore passes an EIP-2612 permit signature into `send` and `approve`, so the token allowance and the payment happen in one transaction. Thruput sends one wallet transaction that adds the payment amount to PayMVC's allowance and then calls `send` or `approve`, which spends exactly that amount. Stellar's `require_auth` authorizes the user's transfer inside the PayMVC call. Solana, Sui, and Aptos pass the user's signer, account, or coin directly.
- **Storage and concurrency.** Shared ordered data, such as the registration directory, can make concurrent writes conflict. A Solana transaction names its accounts before it is signed, and an account has a fixed size, so the program keeps the directory and each account's activity in pages of 32: transactions prepared from the same count use the same page, and only a write that crosses a page boundary makes one fail. Writes to one account still take turns on its write lock; Solana queues them, it does not fail them. Stellar fixes each transaction's storage footprint at simulation. The next directory slot and an account's next activity slot come from counters, so when another transaction moves the counter first, the write falls outside the footprint and the transaction fails on chain; the client explains this, and the user retries. Thruput merges identical ordinary writes, so one-time changes such as registration use exclusive writes. A Thruput `Vector` push takes an exclusive lock on its length for the block, and each payment pushes to both participants' histories: one entry per account lands per block. The node excludes the others and never retries them, so the client sends the same signed bytes again. Sui writes to the shared `App` object go through consensus in order; Sui runs transactions on different objects in parallel, so one object per account would let payments between other accounts proceed side by side. EVM executes each block in order. Aptos executes a block in parallel (Block-STM) and runs a transaction again when an earlier one in the block wrote data that it read; the result matches block order. Aptos keeps the registration count in its own `Directory` resource, so a registration makes only other registrations run again.
- **Storage lifetime.** Stellar persistent entries have a TTL and can be archived; a later transaction restores the ones it needs. Stellar allowances use temporary storage, which expires. Other chains keep storage until it is deleted.
- **Expiry.** See [transaction recovery](recovery.md#per-chain).
- **Read consistency.** EVM reads the dashboard at one block, Aptos at one ledger version, and Sui reads app state in one simulated transaction (the balance is a separate read). Thruput batches view calls at a minimum state height: the balance and the activity count in one batch, the pages in the next. Solana reads the profile and the token account with one `getMultipleAccounts` call at one slot, then passes that slot as `minContextSlot` to the reads that depend on it. Stellar uses separate reads, which are not one atomic snapshot. Every chain pages activity with an absolute cursor, so a new record never shifts a later page.
- **Operation IDs.** Every chain uses a nonzero 32-byte ID. An entry's identity is its sender and operation ID; there is no global entry counter.

## Deployment changes

Each implementation verifies its network and deployment before its first write. Most cache the result for the page load, because the deployed contracts cannot change.

| Chain   | Checks                                                                                                                                                    | Upgradeable |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| EVM     | Chain ID, contract code hash, token address                                                                                                               | No          |
| Solana  | Genesis hash, program with no upgrade authority, mint authority, decimals, token program. The deploy script checks the program hash                       | No          |
| Stellar | Network passphrase, both WASM hashes, token address, decimals                                                                                             | No          |
| Sui     | Chain identifier, package digest, shared `App` object type, coin registry decimals and deleted metadata cap (the deploy script destroys the `UpgradeCap`) | No          |
| Aptos   | Chain ID, both module hashes, asset metadata address, immutable `paymvc` package in a code object                                                         | No          |
| Thruput | Network hash, both contract code hashes, the app's credits address, decimals                                                                              | No          |

The session storage key includes the deployment identity. A new deployment therefore gets new sessions. An RPC-only change keeps them. Solana programs can be upgradeable, so the Solana deployment is deployed with `--final`, and the browser refuses a program that still has an upgrade authority. A new program version gets a new program address.
