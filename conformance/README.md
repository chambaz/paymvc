# Conformance

Shared test code for every implementation. See [testing](../docs/testing.md) for the requirements.

| File                   | Purpose                                                                        |
| ---------------------- | ------------------------------------------------------------------------------ |
| `scenario.ts`          | The two-user scenario that every implementation drives                         |
| `recovery.test.ts`     | Tests for the shared recovery policy                                           |
| `manifest.schema.json` | The schema for each `implementation.json`                                      |
| `verify.mjs`           | Checks deployments, evidence and contract test coverage                        |
| `contract-tests.mjs`   | Reads the contract cases and each implementation's test names for `verify.mjs` |

Run `npm test` and `npm run verify` from the repository root. Use `npm run verify -- --release` to require passing results. Check the recorded revisions before citing those results for a release.
