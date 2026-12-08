## ADDED Requirements

### Requirement: Package command writes an AppBackend definition

The CLI SHALL provide `rayfin package --out <dir>` that builds the project and writes a Fabric AppBackend item definition to `<dir>/<name>.AppBackend/`, where `<name>` is `--item-name` or `id` from `rayfin.yml`, the same default `rayfin up` uses for the item name.
The command SHALL NOT authenticate or call Fabric.

#### Scenario: Static app only

- **WHEN** only auth and static hosting are enabled and the user runs `rayfin package --out ./fabric`
- **THEN** the CLI SHALL write `.platform`, `.fabric-app-metadata.json`, `rayfin.yml`, and `frontend/static-app.zip` under `./fabric/<name>.AppBackend/`
- **AND** SHALL exit `0`

#### Scenario: Data and functions enabled

- **WHEN** data and functions are enabled
- **THEN** the CLI SHALL also write `data/dab-config.json`, `functions/functions-app.zip`, and `functions/deploymetadata.json`

#### Scenario: GraphQL connectors declared

- **WHEN** `rayfin.yml` declares a connector whose type exposes entities (`fabric-sqldatabase`, `fabric-warehouse`, `fabric-sqlanalytics`)
- **THEN** the CLI SHALL write `connectors/<name>/dab-config.json` generated from that connector's entity sources
- **AND** SHALL NOT write one for function-bridge connectors

#### Scenario: Connector schema cannot be generated

- **WHEN** generation fails for a GraphQL connector, or its entity names collide with another connector's or use a reserved name
- **THEN** the CLI SHALL write nothing, fail with `connector-build-failed` and a recovery hint, and exit `1`

#### Scenario: Service disabled after a previous run

- **WHEN** a part exists from a previous run but its service is no longer enabled, or its connector is no longer declared
- **THEN** the CLI SHALL remove that part and report it as `removed`

#### Scenario: Data enabled without entities

- **WHEN** data is enabled but no entities are found
- **THEN** the CLI SHALL skip `data/dab-config.json` and emit a warning

### Requirement: Definition is stage-neutral

The written definition SHALL NOT contain environment-specific or secret values.

#### Scenario: Runtime config excluded

- **WHEN** the static build output contains `rayfin.config.json`
- **THEN** `frontend/static-app.zip` SHALL NOT contain it

#### Scenario: Static app compiles in its backend

- **WHEN** no built script references `rayfin.config.json`
- **THEN** the CLI SHALL still write the definition and SHALL warn that the app keeps calling the backend it was built against, recommending `resolveRayfinConfig()`

#### Scenario: Local and stage settings excluded

- **WHEN** `rayfin.yml` contains `path`, `root`, `folder`, or `buildCommand` under a service, or a redirect URI whose origin is a recorded deployment hosting URL or a `*.fabricapps.net` host
- **THEN** the definition `rayfin.yml` SHALL omit them
- **AND** SHALL express static hosting access as `anonymousAccess`, as `rayfin up` sends it

#### Scenario: Secrets by name only

- **WHEN** secrets are declared under `secrets:` in `rayfin.yml`
- **THEN** the definition `rayfin.yml` SHALL list them under `secrets` as sorted, unique `{ name }` entries without values
- **AND** SHALL omit `auth.email.smtp.password` with a warning

#### Scenario: Secret only in the local secrets file

- **WHEN** a name is present in `rayfin/.env.secrets` but not declared in `rayfin.yml`
- **THEN** the definition SHALL NOT list it
- **AND** the CLI SHALL warn and point to `secrets:` in `rayfin.yml`

### Requirement: Configuration is validated before building

#### Scenario: Configuration rayfin up would reject

- **WHEN** `rayfin.yml` fails the checks `rayfin up` runs (service dependencies, functions configuration including application auth, connectors including duplicate names)
- **THEN** the CLI SHALL fail with `invalid-config` listing every error and a recovery hint, write nothing, and exit `1`
- **AND** SHALL do so in `--dry-run` as well

### Requirement: Item identity is stable

#### Scenario: Project already packaged under another name

- **WHEN** `--item-name` is not given, `<id>.AppBackend` does not exist, and another AppBackend folder in `--out` has a display name equal to the project's `id` or `name`
- **THEN** the CLI SHALL fail with `item-name-mismatch`, name that folder, hint to pass `--item-name`, and write nothing

#### Scenario: Existing logical id kept

- **WHEN** `<name>.AppBackend/.platform` exists with an AppBackend `logicalId`
- **THEN** the CLI SHALL write the same `logicalId`

#### Scenario: First run

- **WHEN** no `.platform` exists and `--logical-id` is not given
- **THEN** the CLI SHALL generate a new GUID

#### Scenario: Folder belongs to another item type

- **WHEN** `.platform` exists but does not describe an AppBackend
- **THEN** the CLI SHALL write nothing, print `❌` with a recovery hint, and exit `1`

#### Scenario: Invalid logical id

- **WHEN** `--logical-id` is not a GUID
- **THEN** the CLI SHALL fail with `invalid-logical-id` and exit `1`

### Requirement: Output is reproducible

#### Scenario: Unchanged source

- **WHEN** the user runs `rayfin package` twice without source changes, including on machines in different time zones
- **THEN** every part SHALL be reported `unchanged` on the second run and no file SHALL be rewritten

#### Scenario: Text parts checked out with CRLF

- **WHEN** a text part on disk differs from the computed one only by CRLF line endings
- **THEN** the CLI SHALL report it `unchanged` and SHALL NOT rewrite it

### Requirement: Check and dry-run modes

#### Scenario: Check passes

- **WHEN** the user runs `rayfin package --out ./fabric --check` and the folder matches the build
- **THEN** the CLI SHALL write nothing and exit `0`

#### Scenario: Check fails

- **WHEN** any part differs, is missing, or should be removed
- **THEN** the CLI SHALL write nothing, report the differing parts, and exit `1`

#### Scenario: Dry run

- **WHEN** the user runs `rayfin package --out ./fabric --dry-run`
- **THEN** the CLI SHALL list the parts that would be written as `planned`, SHALL NOT run builds or write files, and SHALL exit `0`

#### Scenario: Conflicting flags

- **WHEN** `--check` and `--dry-run` are both given
- **THEN** the CLI SHALL print an error with a recovery hint and exit `1`

### Requirement: Output modes

#### Scenario: Interactive

- **WHEN** stdout is a TTY and `--json` is not given
- **THEN** the CLI SHALL print action-oriented progress lines, one line per part with its status, and a next step

#### Scenario: Plain

- **WHEN** output is not a TTY or `--output plain` is given
- **THEN** the CLI SHALL print the same information to stderr without emoji, with progress lines prefixed `[rayfin package]`

#### Scenario: JSON

- **WHEN** `--json` is given
- **THEN** stdout SHALL contain exactly one JSON object with `status` (`success`, `out-of-date`, `error`, or `cancelled`), `mode`, `itemName`, `itemPath`, `logicalId`, `logicalIdSource`, `services`, `upToDate`, `parts`, `removedRedirectUris`, and `warnings`
- **AND** build command output SHALL NOT be written to stdout
- **AND** combining `--json` with `--verbose` SHALL be rejected
