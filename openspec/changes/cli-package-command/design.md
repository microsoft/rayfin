## Context

Fabric Git integration stores each item as a folder named `<displayName>.<ItemType>`.
An AppBackend committed by Fabric looks like this (observed on items deployed with `@microsoft/rayfin-cli` 1.36.2):

```text
sales-leads.AppBackend/
├── .platform                     type, displayName, logicalId
├── .fabric-app-metadata.json     packageVersions
├── rayfin.yml                    workload ServiceSettings, as YAML
├── frontend/static-app.zip
├── data/dab-config.json          { $schema, entities }
├── connectors/<name>/dab-config.json   { $schema, entities }, per GraphQL connector
└── functions/
    ├── functions-app.zip         bundled deploy package
    └── deploymetadata.json       { runtime, functionsMetadata }
```

Comparing that export against the source project that produced it showed:

- `frontend/static-app.zip` has exactly the static build output, minus `rayfin.config.json`.
- `rayfin.yml` is the runtime-settings payload without `packageVersions`, without local build keys (`path`, `root`, `folder`, `buildCommand`), with `assetAccess` mapped to `anonymousAccess`, and without the `*.fabricapps.net` redirect URI that `rayfin up` persists locally.
  Fabric also fills workload defaults (`auth.expiryInMinutes`, `data.dialect`, `data.allowIntrospection`).
- `secrets` lists names only.
- `.platform` and `.fabric-app-metadata.json` are pretty-printed JSON without a trailing newline.

Every part is either something the CLI already produces for `rayfin up` or a deterministic transform of `rayfin.yml`.

## Goals / Non-Goals

**Goals:**

- Produce the same layout and content Fabric commits, from source, offline.
- Keep the item identity stable: reuse an existing `logicalId` so **Update from Git** updates the item instead of creating a new one.
- Byte-identical output for unchanged source, so `--check` is a reliable CI gate and unchanged builds create no Git diff.
- Never write environment-specific or secret values.

**Non-Goals:**

- Committing, pushing, or calling Fabric Git APIs.
- Filling workload defaults; Fabric owns them and applies them on import.
- Matching Fabric's archive compression byte-for-byte; Fabric recompresses on export.
- Changing `rayfin up`.

## Decisions

### Top-level `rayfin package`, not `rayfin up package`

`up` is the authenticated cloud topology; this command never authenticates or touches Fabric, and it is not `dev` (local runtime) either.
A new top-level noun keeps the `dev`/`up` contract intact.

### Derive `rayfin.yml` from `buildRuntimeSettingsPayload`

The definition reuses the exact wire mapping `rayfin up` posts (connectors array → map, `assetAccess` → `anonymousAccess`, local connectors opt-in dropped), moves `connectors` back beside `services` as Fabric stores it, then strips local-only keys, stage-specific redirect origins, `packageVersions`, and `auth.email.smtp.password`.
One mapping means the two paths cannot drift.
Stage-specific origins are the hosting URLs recorded in `.deployments.json` plus any `*.fabricapps.net` origin, which Fabric assigns per item.

### Secret names

Names come only from the committed `secrets:` list in `rayfin.yml`, de-duplicated and sorted.
`rayfin/.env.secrets` is git-ignored, so a name found only there is left out with a warning; including it would make the definition depend on one developer's machine, give every importing workspace a blank secret, and make `--check` fail in CI.
Values are never read into the definition.

### Item name and validation match `rayfin up`

The folder and display name default to `id`, as `rayfin up` names the item, so a packaged app lines up with the folder Fabric commits for its deployed item instead of creating a second AppBackend (with its own SQL database and functions item) on **Update from Git**.
When `--item-name` is omitted and another AppBackend folder in `--out` carries the project's `id` or `name`, the run stops rather than guessing; a workspace folder legitimately holds many items, so only folders matching this project are considered.
Before building, the run applies `validateServiceDependencies`, `validateFunctionsConfig`, and `validateConnectors`, the checks `rayfin up` runs, in every mode including `--dry-run`.

### Cross-machine reproducibility

Archive entries use `Date.UTC(1980, 0, 1)`: the archiver encodes DOS time from UTC fields, so a local-time date produced different bytes in different time zones.
Text parts are compared with CRLF normalized to LF, because Git for Windows checks them out with CRLF by default; archives stay byte-compared, and the guide recommends `eol=lf` for sources.

### Workflow in `common`, I/O in the host

`runPackageWorkflow` is universal and returns `Result<PackageData>`.
Builds, archives, and the item-folder store are injected (`PackageArtifacts`, `DefinitionStore`), because the `Fs` adapter is text-only and builds are Node-specific.
The store resolves every path under `--out` and refuses anything that escapes it.

### Reproducible archives

`packageFolderWithOverrides` accepts an opt-in `entryDate`.
When set, directory entries are sorted, every entry gets that timestamp and mode `0644`, and archiver runs with `statConcurrency: 1` because concurrent stats reorder entries.
The date is 1980-01-01, matching Fabric's own export.

### Item folder ownership

Only the known definition paths are written or removed.
If `<name>.AppBackend/.platform` exists but is not an AppBackend, the run fails with `item-folder-conflict` instead of overwriting another item.

### Connector schemas

Fabric builds each GraphQL connector's API from `connectors/<name>/dab-config.json` in the definition, confirmed with `getDefinition` on an item deployed by `rayfin up`.
`rayfin up` generates that file into the git-ignored `rayfin/.temp/connectors/<name>/` and posts it to the workload, so it never reached the package until it was added explicitly.
`rayfin package` runs the same generator, applies the same reserved-name and cross-connector collision checks, and writes the file verbatim (byte-identical to Fabric's export).
Unlike `rayfin up`, which warns and skips a connector whose generation fails, `rayfin package` fails: a definition without the schema imports successfully but leaves the connector unusable, which is the worst case for a CI gate.
Function-bridge connectors (`fabric-semanticmodel`, `kusto`) have no entities and get no file.
Configs for connectors removed from `rayfin.yml` are deleted from the item folder.

### Values Fabric normalizes on import

The definition carries the project's values as `rayfin up` would send them; Fabric then normalizes some on import.
Observed on items deployed from `rayfin package` output, both by **Update from Git** and by fabric-cicd:
workload defaults are filled (`auth.expiryInMinutes`, `data.dialect`, `data.allowIntrospection`), `auth.password.enabled` is set to `false` (password sign-in is local-only), and a connector `version` of `"1"` becomes `1`.
`rayfin package` does not pre-apply these, so the definition stays a faithful image of `rayfin.yml`; a portal commit after import shows them as a diff.

### Static apps must resolve runtime config

Import regenerates `rayfin.config.json` for the new item, but only apps that create their client through `resolveRayfinConfig()` read it.
A fabric-cicd deployment of a packaged item whose app read `VITE_RAYFIN_*` / `VITE_FABRIC_*` directly imported cleanly yet kept calling the source workspace's backend.
`rayfin package` therefore scans the built scripts for a reference to `rayfin.config.json` and warns when none exists.
The scan is a heuristic (a file-name match), so it catches the common mistake without claiming to prove correct use.

## Risks / Trade-offs

- Secret values are never in the definition, so an item created by **Update from Git** has its secrets declared but empty, and functions that read them fail until values are set.
  `rayfin secret set` cannot target such an item because it only resolves deployments recorded by `rayfin up`.
  → Documented in the guide; tracked as follow-up 6.1 in `tasks.md`.
- Connectors are written as a top-level `connectors` map (keyed by name, kind under `connector`), beside `services`, matching a Fabric-committed item with a `fabric-semanticmodel` connector. `version` keeps the type it has in the project `rayfin.yml`; Fabric's export showed it as a number.
- Build order across npm workspaces matters: static hosting builds before data/functions, as in `rayfin up`. A first run after changing shared packages can therefore differ from a second; `--check` reflects the second.
