# Testing

Tests check what users see, not internal layouts. Every implementation runs the same shared scenario, plus contract, unit, browser, and live-testnet tests.

## Shared scenario

`conformance/scenario.ts` defines the scenario. Each implementation imports it and supplies a driver for its chain.

Two users, A and B, use separate browser contexts. Each creates and funds only its own wallet, registers normally, and finds the other by full address. A and B are test labels only; the app never stores names. Both start with 100 credits and no activity.

| Step | Action                                                             |   A |   B | Activity each |
| ---- | ------------------------------------------------------------------ | --: | --: | ------------: |
| 1    | A sends B 7                                                        |  93 | 107 |             1 |
| 2    | B requests 20 from A; A approves                                   |  73 | 127 |             2 |
| 3    | B requests 5 from A; A declines                                    |  73 | 127 |             3 |
| 4    | A requests 9 from B; B approves                                    |  82 | 118 |             4 |
| 5    | Reload A; its identity, requests, balance, and order are unchanged |  82 | 118 |             4 |
| 6    | B transfers 3 to A outside PayMVC, then B reloads                  |  85 | 115 |             4 |
| 7    | Reset A with confirmation; B is unchanged; A's next wallet is new  |     |     |               |

Use a fresh local deployment for a fixed contact order. Public runs must allow for other registered users.

### Driver

The scenario calls a `ScenarioDriver`, which each implementation writes for its chain in its browser tests. Each implementation's `test:live:browser` runs the scenario through the same driver against the public testnet. `test:live` runs the same steps without a browser, in a chain script (`scripts/live.ts`). A and B each have their own browser context. For an example, see the canonical test in `implementations/ethereum/foundry/tests/e2e/payments.spec.ts`.

| Method                                      | What it does                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `start(user)`                               | Selects Create demo wallet, funds the shown address, selects Start demo, and waits for 100 credits and no activity.    |
| `payment(user, action, amount)`             | Opens the dialog, pastes the other user's full address, enters the amount, submits, and waits for the dialog to close. |
| `resolve(payer, action)`                    | Selects Approve or Decline on the pending request, then waits until that button is gone.                               |
| `expectState(user, balance, activityCount)` | Selects Refresh, then waits for the balance and the number of activity rows.                                           |
| `reload(user)`                              | Reloads the page.                                                                                                      |
| `externalTransfer()`                        | Transfers 3 credits from B to A with the token directly, not through PayMVC.                                           |
| `reset(user)`                               | Resets with confirmation, creates a new wallet, and checks that its address is different.                              |

Fund wallets the way the network allows: a local faucet or a funded local account in browser tests, and the public faucet or a funded deployer in live tests.

`conformance/recovery.test.ts` checks the shared recovery policy: one automatic recheck, then explicit action, and no writes after the view unmounts.

## Contract tests

Every implementation covers each case below with a contract test. One test can cover several cases. A case can be excluded only when the platform makes it impossible to test, for example when the caller cannot be forged, or when the contract has no such operation, for example no paged read.

Each `implementation.json` maps every case to the tests that cover it, or excludes it with a reason, in `contractTests`. It also lists native tests: tests of a platform difference that the README explains, each with a reason. `conformance/verify.mjs` checks the mapping against the test files, so a missing case, an unknown test name, or a test that is neither mapped nor native fails CI.

### Registration and allocation

- **C01** Registration allocates exactly 100 credits.
- **C02** Only the account itself can register.
- **C03** A second registration fails, and it allocates nothing.

### Directory

- **C04** The directory lists each registered account once, in registration order.
- **C05** A directory or activity page limit of 0, or above 50, is rejected.
- **C06** A new registration does not move existing pages.

### Amounts and conservation

- **C07** A transfer moves exactly the amount: the sender loses it, and the recipient gains it.
- **C08** An amount of 0 is rejected.
- **C09** An amount above 1,000,000 is rejected. The amounts 1 and 1,000,000 succeed. An account holds too few credits to send 1,000,000, so a request can show the upper limit.
- **C10** A send without enough credits fails, and it leaves no entry.

### Participants

- **C11** Only the caller's credits can move. Nobody can debit another account.
- **C12** A transfer to yourself is rejected.
- **C13** An unregistered sender or recipient is rejected.

### Operation IDs

- **C14** A reused operation ID from the same sender is rejected, and nothing pays twice.
- **C15** Two operations with the same values and different IDs both succeed.
- **C16** An operation ID of zero is rejected. Where the argument type allows another length, a wrong length is also rejected.

### Requests

- **C17** A request reserves no funds. It is allowed when the payer has too few credits.
- **C18** Only the intended payer can approve or decline.
- **C19** Approval pays the exact amount and marks the request `Paid`, atomically.
- **C20** Decline moves no credits, and it needs no credits.
- **C21** An approval without enough credits fails, and the request stays `Pending`.

### Final states

- **C22** `Paid` and `Declined` are final: no later approve or decline succeeds.
- **C23** Of two competing resolutions, at most one succeeds. Where transactions run one after another, a second resolution that fails shows this.
- **C24** A transfer cannot be approved or declined.

### External transfers

- **C25** A direct token transfer changes balances and adds no app activity. The recipient need not be registered.

### Reads

- **C26** Entry lookup returns nothing for a missing entry, then the entry once it exists.
- **C27** Activity lists an account's entries newest first.
- **C28** The activity cursor is stable when a new entry lands between page reads.
- **C29** A resolved request keeps its position in activity. Approval adds no second row.

## Browser tests

Run against a local chain with real transactions. Cover:

- The shared scenario at 390×844 and 1440×1000.
- Interrupted registration, pending and unknown outcomes, a definite failure, and the saved-transaction retry.
- Stale reads keep the last balance.
- Reset, a read-only second tab, and switching implementations.
- Contact pagination: self at a page boundary, a registration between reads, selection kept while pages load, and a read failure.
- The payment dialog: input kept on error and on mode change, automatic close on success.
- Axe checks for the [interface states](ui.md#transaction-states) in light and dark mode.

Use fixed fonts, locale, timezone, animation settings, and test addresses.

### Visual baselines

Light and dark mode screenshots of the [interface states](ui.md#transaction-states) live in `frontend/tests/visual/`. Run the commands below in `implementations/ethereum/foundry/`. The suite uses the UI fixture and needs no local chain. It runs only in the official Playwright Docker image, so every machine renders the same pixels:

```sh
npm run test:visual         # compare
npm run test:visual:update  # regenerate
```

A person must review every baseline change. Never update a baseline to hide a regression.

Failure injection (for example, a failing RPC) is allowed only in tests. Fixture data is never a production fallback.

## Live tests

Live tests run the shared scenario on the public testnet with real transactions:

```sh
npm run test:live          # chain scenario
npm run test:live:browser  # browser scenario
```

They never reset or fund through debug RPC methods. A faucet outage is a failed run, not a pass. Report a testnet outage apart from an implementation failure.

## Evidence

Each implementation commits one evidence file per public network: `evidence/<network>.json`, for example `evidence/base.json`. The file follows `conformance/evidence.schema.json`:

- `deployment`: the public contract addresses or IDs
- `chain`: the result of `npm run test:live`
- `browser`: one result per viewport from `npm run test:live:browser`

Each result records the network, deployment, tested commit (`revision`), date, final balances and activity counts of users A and B, and transaction hashes in scenario order. Each release run must match the file's network and deployment. A pass ends at 85 and 115 credits with four activity rows each.

Run live tests from a clean working tree, so that `revision` is the code that was tested. A new run replaces the old result; Git keeps the history. Evidence never contains keys, signed transactions, browser profiles, or traces.

Each chain run prints an ID and uses new wallets. Install `flock` (part of `util-linux`) to prevent two processes from using the same run. To continue an interrupted run, use `RESUME_RUN=<id> npm run test:live` with the same clean revision, deployment and network options. Never resume a completed run. Browser runs use fresh contexts. Local runs and changes anywhere in the repository outside `implementations/*/*/evidence/*.json` keep results private.

For a release, run `node conformance/verify.mjs --release <full-tested-SHA>` at the repository root. All destinations must have passed the chain and both browser runs on that revision. Only evidence files can differ from the tested code. The writers check transaction outcomes on the network. The offline verifier checks identity, ordered steps, native identifier formats and reuse. Without `--release`, it checks historical evidence and allows a development manifest marked `awaitingFirstRun` to omit its first evidence file.

## Activity reads

Read 50 recent entries and rotate through at most one older request page per
poll. After approval or decline, check that request first. On Solana and EVM,
revisit resolved requests too: confirmation can precede finality. An EVM block
hash mismatch invalidates the retained pages.

Fill small gaps immediately. With 200 or more arrivals, publish the new head
first, then restore one older page per refresh. Keep at most 200 arrivals
beyond the pages the user requested. Load more retrieves older rows.
This read has a separate budget so pending requests still update.

On Anvil with one request per block and 1,000 loaded rows, reading all 20 pages
took 23 RPC calls and about 388 KB of response bodies. Checking the head and
block used five calls and 23 KB. Checking an older request too used nine calls
and 44 KB. The byte counts depend on the block contents.

## Repository checks

`conformance/verify.mjs` checks that:

- the implementation inventory matches `targets.ts` and each destination has evidence for its public deployment
- each committed evidence file has a chain run and a desktop and mobile browser run, a passed run ends at 85 and 115 credits with four activity rows each, and no field can hold private material
- each run's `revision` is in the current branch's history. CI checks out with `fetch-depth: 0`. Squash the code PR first, then run public tests from the merged `main` revision. Submit the evidence in a separate PR so the tested revision stays in history.
- each implementation's `Caddyfile.template` matches `web/Caddyfile.template` except for `connect-src`, and `connect-src` allows every deployment record's `rpcUrl`

Run it from the repository root for every implementation, or through one implementation's `npm run test:conformance`. It runs only inside the repository. `conformance/validate.ts` validates `implementation.json` and the evidence files against their schemas.

Each implementation also runs its own checks:

```sh
npm run check
npm test
npm run build
npm run test:e2e
```
