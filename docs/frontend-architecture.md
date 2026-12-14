# Frontend architecture

One React application compiles against one implementation at a time. From the
repository root, run `npm ci`, then `npm run dev -w @paymvc/solana-anchor`.
To compare the other Solana client, run `npm run dev -w @paymvc/solana-pinocchio`
in another terminal. They use different ports, caches and deployment records.

## Layout

- `frontend/src/` contains the application, views, input rules and query hooks.
- `implementations/<chain>/<framework>/src/chain/` contains the concrete SDK calls.
- `targets.ts` lists services, networks, ports and public deployment files.
- `frontend/vite.ts` resolves `@chain` to the chosen workspace and `@` to
  `frontend/src`. Each workspace's `tsconfig.json` checks the same source
  against its own SDK types. Native scripts use relative imports.
- The workspace owns its environment, output, tests and native toolchain.
  A frontend build uses committed bindings. The root Dockerfile selects one
  service and serves its `dist/` with that service's Caddy template.

## Data flow

1. `main.tsx` fetches the public deployment record, validates it, and renders `App`.
2. `app.tsx` calls `useDemo(config)`, maps chain data to view rows, validates form input, and renders `PaymentsView`.
3. `use-demo.ts` owns the session, the React Query reads, and the single-writer tab lock. It runs one write at a time and rejects a second one. It calls the chain module for every chain operation.
4. `chain/payments.ts` builds each operation and checks its on-chain effect. `chain/transactions.ts` signs, saves, broadcasts, and confirms.
5. `PaymentsView` renders props and reports user actions. It never calls the chain.

## Chain module

Each implementation exports the same names. A chain can add helpers, but it must not rename these.

| Module            | Exports                                                                                                                                                                | Responsibility                                                                                                              |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `config.ts`       | `Deployment`, `parseDeployment`, `deploymentKey`                                                                                                                       | Validate the deployment record. Create RPC clients. Build the session storage key from the network and deployment identity. |
| `session.ts`      | `Session`, `Intent`, `newSession`, `loadSession`, `saveSession`, `accountFor`, `parseAmount`, `operationId`                                                            | Create, validate, and store the disposable wallet and its transaction journal. Validate amounts. Create operation IDs.      |
| `transactions.ts` | `transact`, `Progress`, `UnknownOutcome`, `BroadcastUnavailable`, `ResultPending`, `RevertedTransaction`, and `ExpiredTransaction` (or `ReplacedTransaction` on EVM)   | Sign, save before broadcast, broadcast, confirm, and reconcile. See [transaction recovery](recovery.md).                    |
| `payments.ts`     | `payments(config, session, persist, progress)` returning `{ setup, execute }`, `verifyDeployment`, `fundingBudget`, `FundingRequired`, `readContacts`, `readDashboard` | Register, send, request, approve, and decline, and verify each effect. Read contacts, balance, and activity.                |
| `browser.ts`      | `deploymentUrl`, `deploymentForBrowser`, `networkDetails`, `recipientAddress`, `sameAddress`, `creationId`, `requestState`, `needsRecheck`                             | Select the deployment, validate addresses and interpret native IDs and states.                                              |

### `transact`

Every chain uses the same first five arguments, then its own:

```ts
transact(config, session, persist, progress, label, ...chainArguments);
```

`label` names the journal record. The label of every record for a payment operation starts with its operation ID, so the shared hook can find and remove them. Every `transact` reports at least two progress messages: `Preparing transaction` before it signs, and `Waiting for confirmation` after it saves the signed transaction. A chain can add others, such as Thruput's `Checking the original transaction` when it reconciles a saved transaction.

## Session

The session is stored in `localStorage` under the deployment key. It holds:

- the disposable private key
- whether setup is complete
- the transaction journal: signed bytes and hashes, saved before broadcast, plus any data the chain needs to prove expiry
- the current unresolved intent, if any

The key never leaves the browser. It never appears in logs, URLs, API calls, errors, or test artifacts. Web Locks allow one writer tab per session; other tabs are read-only.

## Shared files

Edit `frontend/` once. Run `npm test` and `npm run check` at the repository
root and test each affected implementation. Keep native signing, instruction
construction, account lists and proof of effects in the implementation.
The browser imports no other workspace's chain code. The selector navigates
to a different site; it does not load a second SDK.
