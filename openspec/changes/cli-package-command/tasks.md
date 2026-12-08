## Pre-flight

- [x] Loaded `.github/skills/rayfin-cli-ux/SKILL.md`. Cite one rule applied: R6 — `--json` emits exactly one JSON object on stdout; build output is captured (`on-failure`) in JSON mode and `--verbose` + `--json` is rejected.
- [x] Loaded `.github/skills/rayfin-cli-ux/references/cli-ux-guidelines.md`. Cite one section: Command Topology (`dev` vs `up`) — `package` never authenticates, so it is a top-level command rather than an `up` subcommand.
- [x] Every new/changed command, option, argument has a `.description()` (R11).
- [x] Every `❌` error has a recovery hint (R3).
- [x] All three output modes covered in scenarios (R1).
- [x] Destructive ops gated on `--force` (R4). N/A: writes are limited to known definition paths under `--out`, and another item type's folder is refused rather than overwritten.
- [x] Non-interactive behavior preserved (R5). The command never prompts.
- [x] `dev` vs `up` topology rules respected if adding lifecycle commands.

## 1. Definition service (`@microsoft/rayfin-tools-common`)

- [x] 1.1 Add `services/app-definition/layout.ts` with the item type, folder suffix, schema URLs, and part paths.
- [x] 1.2 Add `buildDefinitionRayfinYml` on top of `buildRuntimeSettingsPayload`, stripping local-only keys, stage origins, and smtp passwords, and listing secret names.
- [x] 1.3 Add `.platform` / `.fabric-app-metadata.json` renderers, `.platform` parser, logical id and item name validation.
- [x] 1.4 Export as `_internal/services/app-definition`.
- [x] 1.5 Unit tests against the observed Fabric export.

## 2. Package workflow

- [x] 2.1 Add `workflows/package/` with `write`, `check`, and `plan` modes returning `Result<PackageData>`.
- [x] 2.2 Keep an existing `logicalId`; generate one only on first write; warn when `--logical-id` replaces one.
- [x] 2.3 Report each part as `created`, `updated`, `unchanged`, `removed`, or `planned`; remove parts for disabled services.
- [x] 2.4 Stable failure codes: `project-not-found`, `invalid-item-name`, `invalid-logical-id`, `item-folder-conflict`, `static-build-failed`, `data-build-failed`, `functions-build-failed`, `write-failed`.
- [x] 2.5 Unit tests with an in-memory store, including cancellation.

## 3. CLI command

- [x] 3.1 Add `commands/package/package.ts` (`--out`, `--item-name`, `--logical-id`, `--skip-build`, `--check`, `--dry-run`, `--json`, `--verbose`).
- [x] 3.2 Add host deps: static build + archive without `rayfin.config.json`, DAB generation, functions build + package, path-guarded item store.
- [x] 3.3 Add renderer with recovery hints and exit codes `0`/`1`/`2`.
- [x] 3.4 Register in `src/index.ts`; extend the registration test.
- [x] 3.5 Opt-in reproducible archives in `packageFolderWithOverrides` / `prepareFunctionsDeployPackage`; test that reordering and mtimes do not change bytes.

## 4. Documentation

- [x] 4.1 Add `packages/guide/assets/docs/app-backend/git-integration.md`.
- [x] 4.2 Correct the definition layout in `deployment-pipelines.md` and `docs/contributor/runtime-config-alm.md`; link the new page.
- [x] 4.3 Add `rayfin package` to the CLI command reference.

## 5. Validation

- [x] 5.1 Package a real app and compare with the folder Fabric committed for it: same layout, identical static content, `rayfin.yml` differing only by workload defaults, same `logicalId`.
- [x] 5.2 Package with data and functions enabled and compare the layout with a Fabric-committed item that has both.
- [x] 5.3 Rebuild twice and confirm `--check` reports every part unchanged.
- [x] 5.4 Live round-trip: committed a generated folder (static hosting, data, functions, three secrets) to a Git-connected workspace and ran **Update from Git**. Fabric created the AppBackend, its SQL database with the full schema from `data/dab-config.json`, and the functions item; the frontend loaded with a regenerated `rayfin.config.json` pointing at the new item; the three secrets were declared with `hasValue: false`.

## 6. Follow-ups

- [ ] 6.1 Let `rayfin secret set` / `secret list` target an item that `rayfin up` never recorded, for example an item created by **Update from Git**: accept an explicit target (`--workspace-id <id> --item-id <id>`, or the item display name within a workspace), or add a command that records an existing item in `rayfin/.deployments.json` without deploying to it. Today the only workaround is calling the secrets endpoint directly.
- [ ] 6.2 Optionally report secrets that still have no value after an import (the workload already returns `hasValue`), e.g. in `rayfin up status` once the item can be targeted.
- [ ] 6.3 Update the Git integration guide's secrets section when 6.1 ships.

## 7. Fixes from deployment feedback

- [x] 7.1 Write `connectors` beside `services` in the definition `rayfin.yml`, as Fabric stores it (found by comparing with a committed item that has a `fabric-semanticmodel` connector).
- [x] 7.2 Warn when the static build never loads `rayfin.config.json`: such an app deploys and imports cleanly but keeps calling the backend it was built against (found by a fabric-cicd deployment of a packaged item).
- [x] 7.3 Include `connectors/<name>/dab-config.json` for every `graphql-entities` connector, generated with the same `generateConnectorDabConfigs` `rayfin up` uses, and fail with `connector-build-failed` when one cannot be generated or entity names collide. Found by a fabric-cicd deployment: without the file Fabric created the connector's GraphQL API with an empty schema and the app failed with "No schema document exists for this artifact", while the deploy reported success.

## 8. Review feedback (PR #117)

- [x] 8.1 Default the item name to `rayfin.yml` `id`, as `rayfin up` does; stop with `item-name-mismatch` when `--out` already holds this project under another name.
- [x] 8.2 Use a UTC ZIP entry date so archives are identical in every time zone; test under several `TZ` values.
- [x] 8.3 Compare text parts ignoring CRLF; document `eol=lf` for CI.
- [x] 8.4 Take secret names only from `secrets:` in `rayfin.yml`; warn about names only in `.env.secrets`.
- [x] 8.5 Run the `rayfin up` config checks (service dependencies, functions, connectors) before building, including in `--dry-run`.
