## Why

`rayfin up` is the only way to turn a Rayfin project into a Fabric AppBackend, and it always pushes straight into a workspace through workload management endpoints.
Teams that use Fabric Git integration keep a shared workspace connected to a branch, so Git — not the workspace — is the source of truth.
Today the only way to get an AppBackend into Git is to deploy with `rayfin up` to a Git-connected workspace and commit from the Fabric portal.
That cannot be scripted, needs a live deployment and sign-in just to produce files, and ties the committed artifact to whatever was last deployed instead of to a source commit.

Tracked by [microsoft/rayfin#116](https://github.com/microsoft/rayfin/issues/116).

## What Changes

- Add a top-level `rayfin package` command that builds the project and writes an AppBackend item definition to `<out>/<name>.AppBackend/` in the layout Fabric Git integration commits.
  It runs locally: no sign-in and no Fabric calls.
- Add `--check` (build, compare, exit `1` when out of date, no writes) for pull-request gates, and `--dry-run` (list parts without building or writing).
- Add a universal `app-definition` service in `@microsoft/rayfin-tools-common` that owns the layout, `.platform`, `.fabric-app-metadata.json`, and a stage-neutral `rayfin.yml` derived from the same runtime-settings payload `rayfin up` posts.
- Add a `package` workflow (`common/src/workflows/package/`) returning a typed `Result`; the CLI command is a thin Layer 1 wrapper.
- Make functions/static archives reproducible when requested: `packageFolderWithOverrides` gains an opt-in `entryDate` (sorted entries, fixed timestamp and mode, serialized stats).
  Existing `rayfin up` deploys do not pass it and are unchanged.
- Document the Git integration workflow and correct the definition layout shown in the deployment-pipelines guide and the runtime-config ALM contributor doc.

## Capabilities

### New Capabilities

- `cli-package`: Package a Rayfin project as a Fabric Git-integration-compatible AppBackend item definition.

### Modified Capabilities

- None. `cli-up-fabric-native` still states that `rayfin up` uploads no item definition; that remains true.
  Its rationale ("the `AppBackend` item type does not support CICD/ALM") is outdated now that AppBackend items round-trip through Git integration and Deployment Pipelines, but correcting it is out of scope here.

## Impact

- `packages/tools/common/src/services/app-definition/` — new universal service and tests; exported as `@microsoft/rayfin-tools-common/_internal/services/app-definition`.
- `packages/tools/common/src/workflows/package/` — new workflow and tests.
- `packages/tools/cli/src/commands/package/` — command, host deps, renderer, tests; registered in `src/index.ts`.
- `packages/tools/cli/src/utils/functions-utils.ts`, `src/commands/up/up-functions.ts` — opt-in reproducible archives.
- Docs: new `app-backend/git-integration.md`; updated `deployment-pipelines.md`, `cli/index.md`, `docs/contributor/runtime-config-alm.md`.
- No breaking changes. No new dependencies.
