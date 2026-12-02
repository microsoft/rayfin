import { CONNECTOR_CATALOG } from '../../config/index.js';
import {
  ALL_APP_DEFINITION_PATHS,
  APP_BACKEND_ITEM_TYPE,
  APP_DEFINITION_PATHS,
  buildDefinitionRayfinYml,
  CONNECTOR_CONFIGS_DIR,
  connectorConfigPath,
  isLogicalId,
  itemFolderName,
  parsePlatformFile,
  renderFabricAppMetadata,
  renderPlatformFile,
  RUNTIME_CONFIG_FILE_NAME,
  validateItemDisplayName,
  type AppDefinitionPath,
} from '../../services/app-definition/index.js';
import { cancelled, failed, ok, type Result, type Workflow } from '../types.js';

import type {
  LogicalIdSource,
  PackageData,
  PackageDeps,
  PackagedPart,
  PackageProject,
  PackageRequest,
} from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

class StepFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    override readonly cause?: unknown
  ) {
    super(message);
  }
}

/**
 * Package a Rayfin project as a Fabric AppBackend item definition in the
 * layout Fabric Git integration syncs. Runs entirely locally. @internal
 */
export const runPackageWorkflow: Workflow<
  PackageRequest,
  PackageData,
  PackageDeps
> = async (request, deps) => {
  const isCancelled = () => deps.cancellation.isCancellationRequested;
  if (isCancelled()) return cancelled();
  const warnings: string[] = [];

  try {
    deps.progress.report({
      phase: 'project',
      message: 'Reading project configuration',
    });
    const project = await deps.project.load(request.projectPath);
    if (isCancelled()) return cancelled();
    if (!project) {
      return failed(
        'project-not-found',
        'Rayfin project not found: no rayfin/rayfin.yml at or above this folder.'
      );
    }

    const itemName =
      request.itemName ?? project.config.name ?? project.config.id;
    const nameProblem = validateItemDisplayName(itemName ?? '');
    if (!itemName || nameProblem) {
      return failed(
        'invalid-item-name',
        nameProblem ?? 'The project has no name in rayfin.yml.'
      );
    }
    if (request.logicalId !== undefined && !isLogicalId(request.logicalId)) {
      return failed(
        'invalid-logical-id',
        `The logical id "${request.logicalId}" is not a GUID.`
      );
    }

    const itemFolder = itemFolderName(itemName);
    const partPath = (part: AppDefinitionPath) => `${itemFolder}/${part}`;

    const existingPlatform = await deps.output.read(
      partPath(APP_DEFINITION_PATHS.platform)
    );
    const identity = resolveIdentity(
      request,
      existingPlatform,
      itemFolder,
      deps,
      warnings
    );
    if (identity.status !== 'ok') return identity;

    const services = {
      staticHosting: project.config.services.staticHosting?.enabled === true,
      data: project.config.services.data?.enabled === true,
      functions: project.config.services.functions?.enabled === true,
      graphqlConnectors: (project.config.connectors ?? [])
        .filter(
          (entry) =>
            CONNECTOR_CATALOG[entry.type]?.category === 'graphql-entities'
        )
        .map((entry) => entry.name)
        .sort(),
    };

    if (request.mode === 'plan') {
      const planned = plannedParts(services);
      return ok(
        {
          mode: 'plan',
          itemName,
          itemFolder,
          logicalId: identity.data.logicalId,
          logicalIdSource: identity.data.source,
          services,
          parts: planned.map((path) => ({
            path,
            status: 'planned',
            bytes: null,
          })),
          removedRedirectUris: [],
          upToDate: null,
        },
        warnings
      );
    }

    const built = await buildParts(
      project,
      itemName,
      identity.data.logicalId,
      services,
      request,
      deps,
      warnings
    );
    if (built === 'cancelled') return cancelled(undefined, warnings);

    deps.progress.report({
      phase: 'compare',
      message: 'Comparing with the item folder',
    });
    const parts: PackagedPart[] = [];
    const writes: Array<[string, Uint8Array]> = [];
    const removals: string[] = [];
    const connectorPaths = new Set<AppDefinitionPath>(
      [...built.parts.keys()].filter((path) =>
        path.startsWith(`${CONNECTOR_CONFIGS_DIR}/`)
      )
    );
    for (const path of await existingConnectorConfigs(itemFolder, deps)) {
      connectorPaths.add(path);
    }
    const candidatePaths: AppDefinitionPath[] = [
      ...ALL_APP_DEFINITION_PATHS,
      ...[...connectorPaths].sort(),
    ];
    for (const path of candidatePaths) {
      const content = built.parts.get(path);
      const existing =
        path === APP_DEFINITION_PATHS.platform
          ? existingPlatform
          : await deps.output.read(partPath(path));
      if (!content) {
        if (existing) {
          parts.push({ path, status: 'removed', bytes: null });
          removals.push(partPath(path));
        }
        continue;
      }
      const status = !existing
        ? 'created'
        : sameBytes(existing, content)
          ? 'unchanged'
          : 'updated';
      parts.push({ path, status, bytes: content.byteLength });
      if (status !== 'unchanged') writes.push([partPath(path), content]);
    }
    if (isCancelled()) return cancelled(undefined, warnings);

    if (request.mode === 'write' && (writes.length || removals.length)) {
      deps.progress.report({
        phase: 'write',
        message: 'Writing the item definition',
      });
      try {
        for (const [path, content] of writes) {
          await deps.output.write(path, content);
        }
        for (const path of removals) await deps.output.remove(path);
      } catch (error) {
        return failed(
          'write-failed',
          `Item definition write failed: ${messageOf(error)}`,
          error,
          undefined,
          warnings
        );
      }
    }

    return ok(
      {
        mode: request.mode,
        itemName,
        itemFolder,
        logicalId: identity.data.logicalId,
        logicalIdSource: identity.data.source,
        services,
        parts,
        removedRedirectUris: built.removedRedirectUris,
        upToDate: writes.length === 0 && removals.length === 0,
      },
      warnings
    );
  } catch (error) {
    if (error instanceof StepFailure) {
      return failed(
        error.code,
        error.message,
        error.cause,
        undefined,
        warnings
      );
    }
    return failed(
      'package-failed',
      `Packaging failed: ${messageOf(error)}`,
      error,
      undefined,
      warnings
    );
  }
};

function resolveIdentity(
  request: PackageRequest,
  existingPlatform: Uint8Array | null,
  itemFolder: string,
  deps: PackageDeps,
  warnings: string[]
): Result<{ logicalId: string | null; source: LogicalIdSource | null }> {
  let existingLogicalId: string | undefined;
  if (existingPlatform) {
    const fields = parsePlatformFile(decoder.decode(existingPlatform));
    if (!fields || fields.type !== APP_BACKEND_ITEM_TYPE) {
      return failed(
        'item-folder-conflict',
        `${itemFolder}/.platform exists but does not describe an ${APP_BACKEND_ITEM_TYPE} item.`
      );
    }
    existingLogicalId =
      fields.logicalId && isLogicalId(fields.logicalId)
        ? fields.logicalId
        : undefined;
  }

  if (request.logicalId) {
    if (existingLogicalId && existingLogicalId !== request.logicalId) {
      warnings.push(
        `Replacing logical id ${existingLogicalId} with ${request.logicalId}. Fabric will treat this as a different item.`
      );
    }
    return ok({ logicalId: request.logicalId, source: 'provided' });
  }
  if (existingLogicalId) {
    return ok({ logicalId: existingLogicalId, source: 'existing' });
  }
  if (request.mode === 'plan') {
    return ok({ logicalId: null, source: 'generated' });
  }
  return ok({ logicalId: deps.ids.newLogicalId(), source: 'generated' });
}

function plannedParts(services: PackageData['services']): AppDefinitionPath[] {
  const paths: AppDefinitionPath[] = [
    APP_DEFINITION_PATHS.platform,
    APP_DEFINITION_PATHS.metadata,
    APP_DEFINITION_PATHS.rayfinYml,
  ];
  if (services.staticHosting) paths.push(APP_DEFINITION_PATHS.staticApp);
  if (services.data) paths.push(APP_DEFINITION_PATHS.dabConfig);
  if (services.functions) {
    paths.push(
      APP_DEFINITION_PATHS.functionsApp,
      APP_DEFINITION_PATHS.functionsMetadata
    );
  }
  for (const name of services.graphqlConnectors) {
    paths.push(connectorConfigPath(name));
  }
  return paths;
}

/** Connector configs already in the item folder, so stale ones get removed. */
async function existingConnectorConfigs(
  itemFolder: string,
  deps: PackageDeps
): Promise<AppDefinitionPath[]> {
  const prefix = `${itemFolder}/`;
  const files = await deps.output.list(
    `${itemFolder}/${CONNECTOR_CONFIGS_DIR}`
  );
  return files
    .map((file) => file.slice(prefix.length))
    .filter((path): path is AppDefinitionPath =>
      /^connectors\/[^/]+\/dab-config\.json$/.test(path)
    );
}

async function buildParts(
  project: PackageProject,
  itemName: string,
  logicalId: string | null,
  services: PackageData['services'],
  request: PackageRequest,
  deps: PackageDeps,
  warnings: string[]
): Promise<
  | {
      parts: Map<AppDefinitionPath, Uint8Array>;
      removedRedirectUris: string[];
    }
  | 'cancelled'
> {
  const parts = new Map<AppDefinitionPath, Uint8Array>();
  const options = { skipBuild: request.skipBuild === true };

  parts.set(
    APP_DEFINITION_PATHS.platform,
    encoder.encode(
      renderPlatformFile({ displayName: itemName, logicalId: logicalId! })
    )
  );
  parts.set(
    APP_DEFINITION_PATHS.metadata,
    encoder.encode(renderFabricAppMetadata(project.packageVersions))
  );

  deps.progress.report({
    phase: 'settings',
    message: 'Preparing service settings',
  });
  const yml = buildDefinitionRayfinYml({
    config: project.config,
    environmentOrigins: project.environmentOrigins,
    secretNames: project.secretNames,
  });
  warnings.push(...yml.warnings);
  parts.set(APP_DEFINITION_PATHS.rayfinYml, encoder.encode(yml.content));

  if (services.staticHosting) {
    if (deps.cancellation.isCancellationRequested) return 'cancelled';
    deps.progress.report({
      phase: 'static',
      message: options.skipBuild
        ? 'Packaging the static app'
        : 'Building and packaging the static app',
    });
    const staticApp = await runArtifactStep(
      'static-build-failed',
      'Static app build',
      () => deps.artifacts.buildStaticApp(project, options)
    );
    parts.set(APP_DEFINITION_PATHS.staticApp, staticApp.zip);
    if (!staticApp.readsRuntimeConfig) {
      warnings.push(
        `The static app never loads ${RUNTIME_CONFIG_FILE_NAME}, so its backend URL and key are compiled in and it will keep calling the backend it was built against after import. Create the client with resolveRayfinConfig() from @microsoft/rayfin-client.`
      );
    }
  }

  if (services.data) {
    if (deps.cancellation.isCancellationRequested) return 'cancelled';
    deps.progress.report({
      phase: 'data',
      message: 'Generating the data configuration',
    });
    const config = await runArtifactStep(
      'data-build-failed',
      'Data configuration generation',
      () => deps.artifacts.buildDataConfig(project, options)
    );
    if (config === null) {
      warnings.push(
        'Data is enabled but no entities were found, so data/dab-config.json was not written.'
      );
    } else {
      parts.set(APP_DEFINITION_PATHS.dabConfig, encoder.encode(config));
    }
  }

  if (services.graphqlConnectors.length > 0) {
    if (deps.cancellation.isCancellationRequested) return 'cancelled';
    deps.progress.report({
      phase: 'connectors',
      message: 'Generating connector configurations',
    });
    const configs = await runArtifactStep(
      'connector-build-failed',
      'Connector configuration generation',
      async () => {
        const generated = await deps.artifacts.buildConnectorConfigs(
          project,
          services.graphqlConnectors
        );
        const missing = services.graphqlConnectors.filter(
          (name) => typeof generated[name] !== 'string'
        );
        if (missing.length > 0) {
          throw new Error(
            `no configuration was generated for ${missing.join(', ')}`
          );
        }
        return generated;
      }
    );
    for (const name of services.graphqlConnectors) {
      parts.set(connectorConfigPath(name), encoder.encode(configs[name]));
    }
  }

  if (services.functions) {
    if (deps.cancellation.isCancellationRequested) return 'cancelled';
    deps.progress.report({
      phase: 'functions',
      message: options.skipBuild
        ? 'Packaging functions'
        : 'Building and packaging functions',
    });
    const functions = await runArtifactStep(
      'functions-build-failed',
      'Functions build',
      () => deps.artifacts.buildFunctions(project, options)
    );
    parts.set(APP_DEFINITION_PATHS.functionsApp, functions.zip);
    parts.set(
      APP_DEFINITION_PATHS.functionsMetadata,
      encoder.encode(functions.deployMetadata)
    );
  }

  return { parts, removedRedirectUris: yml.removedRedirectUris };
}

async function runArtifactStep<T>(
  code: string,
  label: string,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new StepFailure(code, `${label} failed: ${messageOf(error)}`, error);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
