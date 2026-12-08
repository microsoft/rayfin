import type {
  CancellationToken,
  Diagnostics,
  Progress,
} from '../../adapters/index.js';
import type { RayfinConfig } from '../../config/index.js';
import type { AppDefinitionPath } from '../../services/app-definition/index.js';

/**
 * What the run does with the definition it computes.
 *
 * - `write` builds the artifacts and updates the item folder.
 * - `check` builds the artifacts and reports drift without writing.
 * - `plan` reports which parts would be produced, without building or writing.
 *
 * @internal
 */
export type PackageMode = 'write' | 'check' | 'plan';

/** Product intent for packaging a project as an AppBackend definition. @internal */
export interface PackageRequest {
  projectPath: string;
  mode: PackageMode;
  /** Overrides the item display name, which defaults to `rayfin.yml` `id`, as `rayfin up` does. */
  itemName?: string;
  /** Overrides the logical id; otherwise the existing one is kept. */
  logicalId?: string;
  /** Package the existing build outputs instead of running build commands. */
  skipBuild?: boolean;
}

/** Project facts the workflow needs, supplied by a host-backed reader. @internal */
export interface PackageProject {
  projectRoot: string;
  config: RayfinConfig;
  /** Hosting URLs recorded for this project's deployments. */
  environmentOrigins: string[];
  /** Secret names declared under `secrets:` in `rayfin.yml`. Values never cross this boundary. */
  secretNames: string[];
  /**
   * Names present only in the local, git-ignored `rayfin/.env.secrets`. They
   * are left out of the definition so it does not depend on one machine.
   */
  undeclaredSecretNames: string[];
  /** Versions recorded in `.fabric-app-metadata.json`. */
  packageVersions: Record<string, string>;
}

/** Options every artifact builder receives. @internal */
export interface ArtifactBuildOptions {
  skipBuild: boolean;
}

/** Packaged functions app plus the metadata Fabric stores beside it. @internal */
export interface FunctionsArtifact {
  zip: Uint8Array;
  deployMetadata: string;
}

/** Packaged static app. @internal */
export interface StaticAppArtifact {
  zip: Uint8Array;
  /**
   * Whether the built scripts load `rayfin.config.json` at runtime. When they
   * do not, the backend URL and key are compiled in, and the app keeps calling
   * the backend it was built against in every workspace it is imported into.
   */
  readsRuntimeConfig: boolean;
}

/** Host-side builders for the binary and generated parts. @internal */
export interface PackageArtifacts {
  /** Build (unless skipped) and zip the static app, excluding runtime config. */
  buildStaticApp(
    project: PackageProject,
    options: ArtifactBuildOptions
  ): Promise<StaticAppArtifact>;
  /** Generate the DAB config; `null` when the project declares no entities. */
  buildDataConfig(
    project: PackageProject,
    options: ArtifactBuildOptions
  ): Promise<string | null>;
  /**
   * Generate the DAB config of every GraphQL connector, keyed by connector
   * name. Throws when any of them cannot be generated: Fabric builds the
   * connector's GraphQL API from this file, and without it the item imports
   * with an empty schema.
   */
  buildConnectorConfigs(
    project: PackageProject,
    connectorNames: readonly string[]
  ): Promise<Record<string, string>>;
  /** Build (unless skipped) and package the functions app. */
  buildFunctions(
    project: PackageProject,
    options: ArtifactBuildOptions
  ): Promise<FunctionsArtifact>;
}

/**
 * Binary-capable store rooted at the output folder. Paths are `/`-separated
 * and relative to that root; the host must keep every path inside it.
 * @internal
 */
export interface DefinitionStore {
  read(path: string): Promise<Uint8Array | null>;
  write(path: string, content: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  /** Files under `dir`, recursively, as `/`-separated paths relative to the root. */
  list(dir: string): Promise<string[]>;
  /** Names of the folders directly under the root; empty when it does not exist. */
  listFolders(): Promise<string[]>;
}

/** Capabilities required by the package workflow. @internal */
export interface PackageDeps {
  project: { load(path: string): Promise<PackageProject | null> };
  artifacts: PackageArtifacts;
  output: DefinitionStore;
  ids: { newLogicalId(): string };
  cancellation: CancellationToken;
  diagnostics: Diagnostics;
  progress: Progress;
}

/** How one definition part compares with what is already on disk. @internal */
export type PackagedPartStatus =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'removed'
  | 'planned';

/** One definition part in the result. @internal */
export interface PackagedPart {
  /** Item-relative path, for example `frontend/static-app.zip`. */
  path: AppDefinitionPath;
  status: PackagedPartStatus;
  /** Size of the produced content; `null` for removed or planned parts. */
  bytes: number | null;
}

/** Where the logical id written to `.platform` came from. @internal */
export type LogicalIdSource = 'existing' | 'provided' | 'generated';

/** Outcome of a package run. @internal */
export interface PackageData {
  mode: PackageMode;
  itemName: string;
  /** Item folder relative to the output root, e.g. `my-app.AppBackend`. */
  itemFolder: string;
  logicalId: string | null;
  logicalIdSource: LogicalIdSource | null;
  services: {
    staticHosting: boolean;
    data: boolean;
    functions: boolean;
    /** Connectors that get a generated DAB config in the definition. */
    graphqlConnectors: string[];
  };
  parts: PackagedPart[];
  /** Redirect URIs left out because they belong to one deployed stage. */
  removedRedirectUris: string[];
  /**
   * `true` when nothing on disk differs from the computed definition; `null`
   * in `plan` mode, where no content is computed.
   */
  upToDate: boolean | null;
}
