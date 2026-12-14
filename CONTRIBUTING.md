# Contributing

Use Node 24.21 and npm 11.19. Run `npm ci` from the repository root. Run native commands in the selected workspace. `web/` has its own install.

Install the test browser with `npx playwright install chromium`.

Thank you for helping. Read the [specification](SPEC.md) first.

## Add a new chain

Follow [Add an implementation](docs/adding-an-implementation.md). It lists the steps, the requirements, and a pull request checklist.

## Change an existing implementation

- Use the target ecosystem's normal patterns.
- Keep native code independent. Do not import code, symlink files, or call scripts from another implementation.
- Share application code through `frontend/` and tests through `conformance/`. See [frontend architecture](docs/frontend-architecture.md#shared-files).
- If you change behavior, check the [comparison](docs/comparison.md) so that the fix reaches every implementation.
- Test authorization and failure paths, not only the happy path.

## Before you open a pull request

Run `npm run check` and `npm test` at the root. In each implementation you changed, run:

```sh
npm run check
npm test
npm run build
npm run test:e2e
npm run test:conformance
```

`npm run test:e2e` runs the browser tests against a local chain. `npm run test:conformance` checks deployment identity, test coverage and evidence and runs only inside the repository. Some implementations need extra toolchains or commands; see their READMEs.

- A person must review every visual baseline change. Never update a baseline to hide a regression.
- Report a testnet outage apart from an implementation failure.
- Never commit keys, browser profiles, signed-transaction journals, `.local/` data, or private working notes.
- In the pull request, explain what changed and which tests you ran.
