# Aptos / Move

PayMVC on Aptos Testnet uses one disposable wallet per user. Toolchain: Aptos CLI 9.6.0 and Node 24.21.0.

Follow a payment from the [shared app](../../../frontend/src/app.tsx) through [the session hook](../../../frontend/src/hooks/use-demo.ts) to [payment construction and verification](src/chain/payments.ts) and [signing and confirmation](src/chain/transactions.ts).

## 1. Run

Run from this directory:

```sh
npm --prefix ../../.. ci
npx playwright install chromium
npm run local
```

`npm run local` starts a disposable Aptos node, faucet, deployment, and frontend on port 5186. It uses ports 8170, 8180, and 8181. Each run resets the node data in `.local/node`. It also overwrites `.local/local-deployer.json` with a fresh deployment wallet, `.local/validator.log`, `.local/node-override.yaml`, and `public/local.json`. It needs no indexer or Docker.

The local launcher disables Aptos telemetry and host disk metrics. Disk-metric collection can block startup on an unavailable FUSE mount. Shutdown terminates the node, deployment, and frontend process groups.

`npm run dev` opens the Testnet frontend on port 5185. Create a wallet, fund its displayed address, then select Start demo. Use separate browser profiles for independent users.

## 2. Architecture

The package has two Move modules:

- [`paymvc::credits`](contracts/sources/credits.move): the fungible asset. It keeps the `MintRef` in a private resource. Its `mint` function has `package` visibility, which the compiler turns into a friend list of this package's modules, so only `paymvc::paymvc` can call it.
- [`paymvc::paymvc`](contracts/sources/paymvc.move): the app. It holds the directory and the entries, and calls `credits::mint` only in `register`.

| Function            | Signature                                                                               |
| ------------------- | --------------------------------------------------------------------------------------- |
| `register`          | `entry register(account: &signer)`                                                      |
| `send`              | `entry send(sender: &signer, to: address, amount: u64, operation: vector<u8>)`          |
| `request`           | `entry request(requester: &signer, payer: address, amount: u64, operation: vector<u8>)` |
| `approve`           | `entry approve(payer: &signer, from: address, operation: vector<u8>)`                   |
| `decline`           | `entry decline(payer: &signer, from: address, operation: vector<u8>)`                   |
| `registered`        | `#[view] registered(account: address): bool`                                            |
| `profile_count`     | `#[view] profile_count(): u64`                                                          |
| `profiles`          | `#[view] profiles(start: u64, limit: u64): vector<address>`                             |
| `entry`             | `#[view] entry(from: address, operation: vector<u8>): Option<Entry>`                    |
| `activity_count`    | `#[view] activity_count(account: address): u64`                                         |
| `activity`          | `#[view] activity(account: address, before: u64, limit: u64): vector<Entry>`            |
| `credits::metadata` | `#[view] metadata(): Object<Metadata>`                                                  |

`Entry { from, to, operation, amount, kind, state }` uses the Move 2 enums `Kind { Transfer, Request }` and `State { Pending, Paid, Declined }`. The view API returns an enum value as `{ "__variant__": "Paid" }`.

Storage:

- The `Directory` resource at the package address holds the registered addresses, `Table<u64, address>`, and their count.
- The `Entries` resource holds all entries, `Table<EntryKey, Entry>`, keyed by `(from, operation)`. There is no global entry counter.
- Each registered address holds a `Profile` resource with its activity, `Table<u64, EntryKey>` with a count. `activity(account, before, limit)` returns the entries with history index below `before`, newest first. The client starts with `before = activity_count`, so a new entry cannot shift a later page.

A send or a request adds three table items: the entry and one activity item for each participant. Approve and decline change the entry in place. Each new item pays a storage deposit, which is refunded only when the item is deleted; PayMVC never deletes one.

Aptos runs a block's transactions in parallel (Block-STM). It records what each transaction reads and writes, and runs a transaction again when an earlier one in the block wrote data that it read. A resource is one value to Block-STM, and a new table item is its own value. So the directory count lives apart from the entries: every registration writes `Directory`, and payments read only the `Entries` table handle, which never changes. A registration therefore makes only other registrations in its block run again. Payments between different accounts write different table items and `Profile` resources and do not conflict. The counts are not aggregators, because each count is also the key of the next table item, and reading an aggregator's value removes its parallelism.

Errors are numbered constants with doc comments, so the node shows the name and text in `vm_status`: `E_ALREADY_REGISTERED` (1), `E_NOT_REGISTERED` (2), `E_INVALID_PARTICIPANTS` (3), `E_INVALID_AMOUNT` (4), `E_INVALID_OPERATION` (5), `E_OPERATION_USED` (6), `E_NOT_FOUND` (7), `E_UNAUTHORIZED` (8), `E_NOT_PENDING` (9), `E_INVALID_PAGE` (10). Insufficient credits abort in `0x1::fungible_asset` and roll back the whole transaction.

Native differences from the [contract interface](../../../docs/contract-interface.md):

- The caller is the `&signer` argument. Move has no implicit caller.
- Amounts are `u64`, the fungible-asset amount type.
- The token balance is read with the framework view `0x1::primary_fungible_store::balance`, not an app function, because any wallet reads the standard asset the same way.

Frontend:

- `src/chain/config.ts`: deployment record, RPC client, uncached ledger reads, APT formatting.
- `src/chain/session.ts`: one Ed25519 key, deployment-bound storage, intent validation, exact amounts, 32-byte operation IDs, and entry IDs (`"<from>:<operation>"`).
- `src/chain/transactions.ts`: signing, saved signed bytes, hash reconciliation, and the sequence-number proof.
- `src/chain/errors.ts`: names the PayMVC error in a failed simulation, for example "Choose a different, registered PayMVC account." for `E_NOT_REGISTERED`.
- `src/chain/payments.ts`: view calls and entry-function construction for registration, payments, balances, and activity.
- `../../../frontend/src/app.tsx`: maps chain data to the shared view.

Operation IDs go to the contract as bytes. The TypeScript SDK encodes a string argument for `vector<u8>` as UTF-8 text, so `operationBytes` converts the hex ID first.

[Payments](src/chain/payments.ts) reads actual fungible-asset balances. The dashboard reads the balance, the activity count, and every activity page at one ledger version from `latestLedger`, which bypasses the SDK's ledger cache. A load-balanced endpoint can send a view to a node that has not reached that version yet, so a failed read runs once more at a fresh version. The UI reads five contacts and 50 activity entries initially. Requests reserve no funds. Only the intended payer can resolve a pending request; approval transfers the amount and changes its state atomically.

Successful immutable-package verification is shared within the page session. Reload or a new deployment configuration triggers verification again. Failed verification is never cached.

## 3. Token model

Credits are a native Aptos fungible asset with zero decimals. Each account holds credits in its primary store. Fungible assets are the current Aptos token standard and replace the legacy `coin` module. Any account can receive a direct transfer through `0x1::primary_fungible_store::transfer`; the receiver does not need to register first. Decline moves no funds, so it works even when the payer holds no credits.

## 4. Funding

Use Testnet for public verification. The [Aptos faucet](https://aptos.dev/network/faucet) may require authentication and may rate-limit requests. The public Aptos API rate-limits anonymous browser traffic, and one full scenario can exceed the limit. See the provider's current limits.

To use a keyed endpoint, set `VITE_RPC_URL` to the provider's full node API, ending in `/v1` like the public URL (for example `https://aptos-testnet.g.alchemy.com/v2/<key>/v1`, which holds its key) in `.env.local`, which Git ignores. Providers that expect the key in the `Authorization` header, such as Geomi, also need `VITE_APTOS_API_KEY`; the client sends it as a bearer token. The app, `npm run test:live`, and `npm run test:live:browser` all use it in place of the deployment's public URL. A key in `VITE_RPC_URL` or `VITE_APTOS_API_KEY` is shipped to the browser, so use a client key and restrict it to your site's origins in the provider dashboard before you host the app. The hosted site's Content Security Policy allows the public Testnet API and Alchemy's Aptos Testnet host, which the hosted site uses. For another provider, also add its host to `connect-src` in `Caddyfile.template`. The site sends no `Referer` header, so restrict the key by origin, not by referrer.

The estimated starting budget is 0.1 APT. Fee estimates can change. Application transactions cap the gas reservation at 50,000 gas units (`MAX_GAS_AMOUNT`), because the SDK default reserves 2,000,000 units. Registration uses about 19,000.

## 5. Confirmation and recovery

The general policy is in [transaction recovery](../../../docs/recovery.md).

[Transactions](src/chain/transactions.ts) saves the signed BCS transaction and its hash before submission. Storage failure stops submission. Recovery checks or resubmits those exact signed bytes. A timeout does not create a replacement payment.

Confirmation requires a committed successful user transaction and the expected application state: `entry(from, operation)` shows the expected participants, amount, kind, and state. The contract rejects a second entry with the same `(from, operation)` (`E_OPERATION_USED`), so a retry cannot pay twice. Reorganizations do not apply: Aptos consensus gives finality when a transaction commits, so the application does not use an EVM-style confirmation count. Reads after a commit use its ledger version, so a lagging node cannot hide the result. The transaction wait is bounded to 30 seconds. Failed reads retain the last displayed balance.

Before signing, the client checks that the wallet holds the maximum gas fee and simulates the call. A failed simulation is shown by its PayMVC error name, and nothing is signed. A submission that the node refuses for lack of APT keeps the saved bytes and asks for funds; the same bytes can still succeed.

Application transactions expire ten minutes after the ledger time read during preparation, so a wrong device clock does not change expiry.

When the node does not know the saved hash, the client proves the outcome from the account's sequence number, which needs no transaction history. It reads the latest ledger, then reads the sender's `0x1::account::Account` sequence number and the operation's effect at that same version, so the reads agree even behind a load balancer:

- **Sequence number not yet used, and ledger time past expiry.** The transaction can never commit. The client allows a new attempt.
- **Sequence number used.** Some transaction consumed it. If the node still has history, the transaction at that sequence number names which one. Otherwise state decides: PayMVC effects are never undone, so an effect that is absent at that version proves that the saved transaction did not apply. Fixture funding and external transfers have no PayMVC entry. Without transaction history the client keeps their signed bytes and reports an unknown outcome.
- **Otherwise.** The client sends the same signed bytes again.

This is the Aptos form of EVM's "nonce passed" check. When the expected entry or registration is already on chain, the client confirms the saved transaction directly. Definitive failure or proven expiry requires an explicit retry.

Transactions use sequence numbers, not orderless transactions. Orderless transactions must expire within 100 seconds, but they have no sequence number, so the only proof would be ledger time plus an absent effect. Each session has one writer, so sequence numbers cost nothing here. Aptos also supports fee-payer transactions, where another account pays gas. PayMVC does not use them, because each user funds a disposable wallet and a sponsor would need a server key.

The contract emits `Registered`, `Created`, and `Resolved` events (`#[event]`). `Resolved` names the requester and the payer. The app reads state, not events; the events let explorers and indexers follow payments.

Web Locks protect writes across tabs. Reset removes only the current local session after confirmation; it does not cancel pending transactions or erase chain state.

## 6. Deploy

```sh
aptos move deploy-object --package-dir contracts --address-name paymvc --private-key-file <key> --url https://api.testnet.aptoslabs.com --assume-yes
```

`npm run deploy` runs that command for you:

1. It requires Testnet chain ID 2 before using the CLI and checks it again before writing the public record. It creates `.local/testnet-deployer.json` if needed and prints its address.
2. If `public/deployment.json` exists, it verifies that deployment again and publishes nothing. If the record is not a code-object publication by this deployer, or the lookup fails, it stops. `npm run deploy -- --replace` publishes a new deployment instead.
3. Before it publishes, it checks that the deployer holds at least 0.1 APT. It saves the deployer, sequence number and previous deployment hash in `.local/testnet-publication.json`. After an interruption, rerun the command. Even with `--replace`, it checks the saved hash or sequence before publishing again. Keep this file until verification succeeds. If the CLI failed before submission, verify the deployer's transaction history and that no transaction can still land before removing the file.
4. It runs `aptos move deploy-object` with a temporary CLI profile under `.local/` (mode 0600), removed afterwards. The profile holds the key and the endpoint, so neither appears on a command line. `RPC_URL` can select a keyed endpoint. `Move.toml` sets `upgrade_policy = "immutable"`.
5. It reads the publication's hash from the CLI's JSON output and the code object's address from its `Publish` event, compiles the source for that address, and checks that both published modules match it byte for byte. Then it verifies the chain ID, the asset metadata, and the immutable policy, and writes `public/deployment.json`. The browser repeats the module hash and policy checks once per page load.

`deploy-object` publishes into a new object whose address derives from the deployer's address and sequence number. So each deployment has its own address, and the same deployer can publish again without a new key. The package is immutable, so nobody can change `credits` or `paymvc`. The object's owner, the deployer, can still publish another package at that address. Such a package cannot reach PayMVC's resources or call `credits::mint`, so the browser checks only the `paymvc` package and ignores others. The session key includes the package address and publish hash, so a new deployment gets new sessions. Keep `.local/` private.

`LOCAL=1 npm run deploy` does the same against the local node; `npm run local` runs it for you.

## 7. Verification

```sh
npm run check
npm test
npm run build
npm run test:e2e
npm run test:conformance
```

`npm test` runs the Move unit tests in `contracts/tests/` and the Vitest unit tests in `tests/unit/`. The [contract test cases](../../../docs/testing.md#contract-tests) list what the Move tests must prove, and `contractTests` in `implementation.json` maps each case to its tests. Two cases are excluded, because a test cannot forge a `&signer`: only the account itself can register (C02), and credits move only from the signer (C11). `npm run test:e2e` starts `npm run local` and runs the browser tests in `tests/e2e/` against real local transactions. Run browser suites one at a time. `npm run test:conformance` checks deployment records, contract test coverage and evidence. CI runs these commands in `.github/workflows/aptos.yml`.

Local tests submit fresh transactions for duplicate registration and a repeated send. They check the Move aborts, directory membership, original entry, both balances and both histories. Separate tests check concurrent sends to one receiver and sends between two unrelated pairs.

Public acceptance runs against Testnet:

```sh
npm run test:live
npm run test:live:browser
```

Public acceptance uses the deployment wallet to fund independent fixture users with 0.2 APT each. One user spends about 0.055 APT at a gas price of 100 octas, so a full run (chain, desktop, and mobile: six users) needs about 1.3 APT in the deployment wallet.

Both commands write `evidence/testnet.json` in the format of `../../../conformance/evidence.schema.json`. `npm run test:live` replaces the `chain` result. `npm run test:live:browser` replaces the `browser` result for each viewport. A command keeps the other results if the deployment is the same, and starts a new file if the deployment changed. Each result records the commit (`git rev-parse HEAD`), the final balances and activity counts of users A and B, and the transaction hashes in scenario order. `npm run check` validates every file in `evidence/`.

Each chain run creates fresh wallets in `.local/runs/<id>/`. To resume an interrupted run on the same clean revision and deployment, use `RESUME_RUN=<id> npm run test:live`. Local runs and repository changes outside `implementations/*/*/evidence/*.json` keep evidence private.

## 8. References

- [Aptos fungible assets](https://aptos.dev/build/smart-contracts/fungible-asset)
- [Aptos TypeScript SDK](https://aptos.dev/build/sdks/ts-sdk)
- [Aptos CLI](https://aptos.dev/build/cli)
- [Aptos faucet](https://aptos.dev/network/faucet)
