---
sidebar_position: 47
---

# Fabric Git integration

Fabric [Git integration](https://learn.microsoft.com/en-us/fabric/cicd/git-integration/intro-to-git-integration) connects a workspace to a Git branch so the branch, not the workspace, is the source of truth for its items.
`rayfin package` writes your app as an AppBackend item definition in the folder layout Git integration syncs, so you can commit it next to your source and let Fabric pick it up with **Update from Git**.

`rayfin package` runs locally.
It does not sign in, call Fabric, or deploy anything.

## Typical workflow

1. Develop on a feature branch and test against your own workspace with `rayfin up`, as usual.
2. When the feature is ready, package the app into the folder your shared workspace syncs:

   ```bash
   npx rayfin package --out ../fabric-workspace
   ```

3. Commit the generated `<name>.AppBackend/` folder and open a pull request.
4. After the merge, run **Update from Git** in the Git-connected workspace.
   Fabric imports the item and writes a fresh `rayfin.config.json` for that workspace, so the same bundle works in every stage.
   See [Fabric Deployment Pipelines](./deployment-pipelines.md) for why your app must resolve its backend with `resolveRayfinConfig()`.
   `rayfin package` warns when the built app never loads `rayfin.config.json`; such an app keeps calling the backend it was built against after import.

## What gets written

```text
<out>/<name>.AppBackend/
├── .platform                    Item type, display name, and logical id
├── .fabric-app-metadata.json    Rayfin package versions used to build the item
├── rayfin.yml                   Service settings, without local or stage-specific values
├── frontend/static-app.zip      Compiled static app (when static hosting is enabled)
├── data/dab-config.json         Generated data configuration (when data is enabled)
├── connectors/<name>/
│   └── dab-config.json          Generated schema of each SQL-backed connector
└── functions/
    ├── functions-app.zip        Packaged functions app (when functions are enabled)
    └── deploymetadata.json      Function metadata Fabric reads at import
```

Parts for services you turn off, and configs for connectors you remove, are deleted on the next run.

Connectors that expose entities (`fabric-sqldatabase`, `fabric-warehouse`, `fabric-sqlanalytics`) each get a `dab-config.json` generated from the entity classes under `rayfin/connectors/<name>/`, the same file `rayfin up` applies.
Fabric builds the connector's GraphQL API from it, so `rayfin package` fails rather than write a definition without it.
Function-backed connectors (`fabric-semanticmodel`, `kusto`) have no entities and need no file.

The definition is deliberately stage-neutral:

- `rayfin.yml` keeps only the settings the workload reads.
  Local build settings such as `path`, `folder`, and `buildCommand` are left out.
- Redirect URIs for Fabric-assigned hosting URLs (`*.fabricapps.net`) and for workspaces you deployed to with `rayfin up` are left out, because each workspace gets its own.
- Secrets are listed by name only, and only those declared under `secrets:` in `rayfin.yml`.
  A name that exists only in your local `rayfin/.env.secrets` is left out with a warning, because that file is not committed and the definition must not depend on one machine.
  See [Set secret values after the import](#set-secret-values-after-the-import).
- `rayfin.config.json`, `.env` files, publishable keys, and tenant, workspace, and item ids are never written.

Fabric normalizes some values when it imports the item:

- It fills defaults such as `auth.expiryInMinutes`, `data.dialect`, and `data.allowIntrospection`.
- It turns `auth.password.enabled` off, because password sign-in is for local development only.
- It stores a connector's `version` as a number.

If you later commit the item from the Fabric portal, those changes appear in the diff; that is expected.

## Set secret values after the import

**Update from Git** creates the item with every secret declared in `rayfin.yml`, but without values, because values never go into Git.
Until you set them, a function that reads `ctx.Secrets` gets no value for them.
That usually surfaces as a function error on first use.

Set the values in each workspace after the first import.
Values that point at the app's own resources must use that workspace's resources.
For example, an item with data enabled gets its own SQL database in each workspace, so a `SQL_SERVER` or `SQL_DATABASE` secret must name the database in that workspace, not the one you deployed to with `rayfin up`.

> **Note:** `rayfin secret set` currently writes only to deployments recorded by `rayfin up` in `rayfin/.deployments.json`.
> An item created by **Update from Git** is not recorded there, so the CLI cannot target it yet.

## Keeping the item identity stable

The item folder is named after `id` in `rayfin.yml`, the same name `rayfin up` gives the item, so packaging an app that `rayfin up` already deployed lines up with the folder Fabric committed for it.
If the output folder already holds an item for this project under a different name, for example one written with an earlier `--item-name`, `rayfin package` stops instead of writing a second folder that Fabric would import as a second item.
Pass `--item-name` with that name to keep updating it.

`.platform` carries a `logicalId` that Fabric uses to match the folder to an item in the workspace.
On the first run `rayfin package` generates one; after that it keeps whatever is in the existing `.platform`, including one Fabric wrote, so **Update from Git** updates the same item instead of creating a new one.
Pass `--logical-id <guid>` only when you need to match a specific existing item.

## Checking in CI

Archives are written with sorted entries and fixed timestamps, so rebuilding unchanged source produces byte-identical files.
That makes a pull-request check reliable:

```bash
npx rayfin package --out ../fabric-workspace --check
```

`--check` builds the app and compares the result with the committed folder without writing anything.
It exits with `1` when the folder is out of date, and `--json` reports which parts differ.

Text parts (`.platform`, `rayfin.yml`, and the JSON files) are compared ignoring line endings, so a Windows checkout with `core.autocrlf=true` still passes.
The archives are compared byte for byte, and they are built from your source files, so check sources out with LF line endings on every machine that runs the build.
Add this to the app repository's `.gitattributes`:

```text
* text=auto eol=lf
```

Before building, `rayfin package` runs the same `rayfin.yml` checks as `rayfin up` (service dependencies, functions authentication, and connectors), so a configuration that `rayfin up` would reject fails here instead of during **Update from Git**.

## Options

| Option | Description |
| --- | --- |
| `-o, --out <dir>` | Folder synced by Git integration. The item is written to `<dir>/<name>.AppBackend`. Required. |
| `--item-name <name>` | Item display name. Defaults to `id` in `rayfin.yml`, the same name `rayfin up` uses. |
| `--logical-id <guid>` | Logical id for `.platform`. Defaults to the existing one, or a new GUID. |
| `--skip-build` | Package existing build output without running build commands. |
| `--check` | Build and compare with the folder without writing. Exits `1` when out of date. |
| `-n, --dry-run` | List the parts that would be written without building or writing. |
| `--json` | Print one JSON object with the result. |
| `-v, --verbose` | Print diagnostic detail. |
