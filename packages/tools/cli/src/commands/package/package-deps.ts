import { randomUUID } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';

import {
  noopCancellationToken,
  type CancellationToken,
  type Diagnostics,
  type Progress,
} from '@microsoft/rayfin-tools-common/_internal/adapters';
import { RUNTIME_CONFIG_FILE_NAME } from '@microsoft/rayfin-tools-common/_internal/services/app-definition';
import type {
  DefinitionStore,
  PackageDeps,
  PackageProject,
} from '@microsoft/rayfin-tools-common/_internal/workflows';

import { generateConnectorDabConfigs } from '../../services/connector-generator.js';
import {
  loadRayfinConfig,
  readSecretNames,
  resolveServicePath,
  resolveServiceRoot,
  type ServiceBuildOptions,
} from '../../utils/config-utils.js';
import {
  detectConnectorEntityCollisions,
  detectReservedConnectorEntityNames,
  formatConnectorEntityCollisionError,
  formatReservedConnectorEntityNameError,
} from '../../utils/connector-apply.js';
import { generateDabConfig } from '../../utils/dab-config-generator.js';
import { listDeploymentsState } from '../../utils/deployments-registry.js';
import { packageFolderWithOverrides } from '../../utils/functions-utils.js';
import { resolveDeclaredPackageVersions } from '../../utils/package-versions.js';
import { findRayfinProjectRoot } from '../../utils/project-utils.js';
import {
  findUnparseableScripts,
  MAX_ZIP_SIZE_BYTES,
  runStaticBuildCommand,
  validateStaticFolder,
} from '../../utils/static-hosting-utils.js';
import {
  buildFunctionsForDeploy,
  prepareFunctionsDeployPackage,
} from '../up/up-functions.js';

/**
 * Timestamp written on every ZIP entry. It matches what Fabric writes when it
 * commits the item, so unchanged content produces byte-identical archives.
 * UTC because the archiver encodes DOS time from UTC fields; a local-time date
 * would shift with the machine's time zone and break `--check` across them.
 */
export const DEFINITION_ZIP_ENTRY_DATE = new Date(Date.UTC(1980, 0, 1));

/** Inputs for {@link createPackageDeps}. @internal */
export interface PackageDepsOptions {
  outDir: string;
  progress: Progress;
  diagnostics: Diagnostics;
  /** How build command output is shown; `on-failure` keeps stdout clean. */
  buildOutput: NonNullable<ServiceBuildOptions['output']>;
  cancellation?: CancellationToken;
}

/** Supply filesystem-backed readers, builders, and the item folder store. @internal */
export function createPackageDeps(options: PackageDepsOptions): PackageDeps {
  const buildOptions: ServiceBuildOptions = {
    output: options.buildOutput,
    diagnostics: options.diagnostics,
  };
  return {
    project: { load: readPackageProject },
    artifacts: {
      async buildStaticApp(project, { skipBuild }) {
        const staticConfig = project.config.services.staticHosting!;
        const serviceRoot = resolveServiceRoot(
          project.projectRoot,
          'staticHosting',
          staticConfig.path ?? '.'
        );
        if (!skipBuild && staticConfig.buildCommand) {
          const built = await runStaticBuildCommand(
            serviceRoot,
            staticConfig,
            buildOptions
          );
          if (!built) {
            throw new Error(
              `The build command "${staticConfig.buildCommand}" failed.`
            );
          }
        }
        const validation = validateStaticFolder(serviceRoot, staticConfig);
        if (!validation.exists || validation.empty) {
          throw new Error(
            validation.message ?? 'The static build output folder is empty.'
          );
        }
        const unparseable = findUnparseableScripts(validation.resolvedPath);
        if (unparseable.length > 0) {
          throw new Error(
            `The built bundle is not parseable JavaScript: ${unparseable.join('; ')}`
          );
        }
        const zip = await packageFolderWithOverrides(
          validation.resolvedPath,
          {},
          {
            excludeRootPaths: new Set([RUNTIME_CONFIG_FILE_NAME]),
            entryDate: DEFINITION_ZIP_ENTRY_DATE,
            maxCompressedBytes: MAX_ZIP_SIZE_BYTES,
          }
        );
        try {
          return {
            zip: readFileSync(zip.zipPath),
            readsRuntimeConfig: bundleReadsRuntimeConfig(
              validation.resolvedPath
            ),
          };
        } finally {
          zip.cleanup();
        }
      },

      async buildDataConfig(project, { skipBuild }) {
        const dataConfig = project.config.services.data;
        const result = await generateDabConfig({
          dialect: dataConfig.dialect || 'mssql',
          projectRoot: project.projectRoot,
          serviceRoot: resolveServicePath(project.projectRoot, dataConfig.path),
          buildCommand: skipBuild ? undefined : dataConfig.buildCommand,
          silentBuild: options.buildOutput !== 'inherit',
          buildOutput: options.buildOutput,
          diagnostics: options.diagnostics,
        });
        if (result.entities.length === 0) return null;
        return readFileSync(result.configPath, 'utf8');
      },

      async buildConnectorConfigs(project, connectorNames) {
        // Same generator `rayfin up` uses before it applies each connector.
        const outcome = await generateConnectorDabConfigs({
          projectRoot: project.projectRoot,
          connectors: project.config.connectors,
          connectorNames: [...connectorNames],
          mode: 'silent',
          diagnostics: options.diagnostics,
        });
        const failures = outcome.results.filter(
          (result) => result.status === 'error'
        );
        if (failures.length > 0) {
          throw new Error(
            failures
              .map(
                (result) => `${result.name}: ${result.error ?? result.reason}`
              )
              .join('; ')
          );
        }
        const reserved = detectReservedConnectorEntityNames(
          project.projectRoot,
          outcome.generated
        );
        if (reserved.length > 0) {
          throw new Error(formatReservedConnectorEntityNameError(reserved));
        }
        const collisions = detectConnectorEntityCollisions(
          project.projectRoot,
          outcome.generated
        );
        if (collisions.length > 0) {
          throw new Error(formatConnectorEntityCollisionError(collisions));
        }
        return Object.fromEntries(
          outcome.results
            .filter(
              (result) => result.status === 'generated' && result.configPath
            )
            .map((result) => [
              result.name,
              readFileSync(result.configPath!, 'utf8'),
            ])
        );
      },

      async buildFunctions(project, { skipBuild }) {
        const functionsConfig = project.config.services.functions!;
        const serviceRoot = resolveServiceRoot(
          project.projectRoot,
          'functions',
          functionsConfig.path ?? 'rayfin/functions'
        );
        await buildFunctionsForDeploy(serviceRoot, functionsConfig, {
          skipBuild,
          output: options.buildOutput,
          diagnostics: options.diagnostics,
        });
        const prepared = await prepareFunctionsDeployPackage(serviceRoot, {
          isCompiledZip: true,
          zipEntryDate: DEFINITION_ZIP_ENTRY_DATE,
        });
        try {
          return {
            zip: readFileSync(prepared.zip.zipPath),
            deployMetadata: prepared.deployMetaData,
          };
        } finally {
          prepared.zip.cleanup();
        }
      },
    },
    output: createDefinitionStore(options.outDir),
    ids: { newLogicalId: randomUUID },
    cancellation: options.cancellation ?? noopCancellationToken,
    diagnostics: options.diagnostics,
    progress: options.progress,
  };
}

/**
 * Read the project, its recorded hosting URLs, and its secret names. Only the
 * names declared in `rayfin.yml` go into the definition; names found only in
 * the git-ignored `.env.secrets` are reported so the output does not depend on
 * one machine. @internal
 */
export async function readPackageProject(
  path: string
): Promise<PackageProject | null> {
  let projectRoot: string;
  try {
    projectRoot = findRayfinProjectRoot(path, { silent: true });
  } catch (error) {
    if (
      error instanceof Error &&
      /could not find rayfin project root/i.test(error.message)
    ) {
      return null;
    }
    throw error;
  }
  const config = loadRayfinConfig(projectRoot, { silent: true });
  if (!config) return null;

  const declaredSecrets = readSecretNames(projectRoot);
  const environmentOrigins = listDeploymentsState(projectRoot)
    .deployments.map(({ record }) => record.hostingUrl)
    .filter((url): url is string => Boolean(url));

  return {
    projectRoot,
    config,
    environmentOrigins,
    secretNames: declaredSecrets,
    undeclaredSecretNames: readSecretFileNames(
      join(projectRoot, 'rayfin', '.env.secrets')
    ).filter((name) => !declaredSecrets.includes(name)),
    packageVersions: resolveDeclaredPackageVersions(
      projectRoot,
      config.services
    ),
  };
}

/** Names in a `KEY=VALUE` secrets file. Values are discarded. @internal */
export function readSecretFileNames(secretsFile: string): string[] {
  if (!existsSync(secretsFile)) return [];
  const names: string[] = [];
  for (const line of readFileSync(secretsFile, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    names.push(trimmed.slice(0, eq).trim());
  }
  return names;
}

/**
 * Whether any emitted script references the runtime config file, which is how
 * `resolveRayfinConfig()` ends up in a bundle. A heuristic: it only looks for
 * the file name, so a bundle that names it without loading it still passes.
 * @internal
 */
export function bundleReadsRuntimeConfig(staticDir: string): boolean {
  const pending = [staticDir];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        pending.push(path);
      } else if (
        entry.isFile() &&
        /\.(?:m?js|cjs)$/.test(entry.name) &&
        readFileSync(path, 'utf8').includes(RUNTIME_CONFIG_FILE_NAME)
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Item folder store rooted at `outDir`; refuses paths that leave it. @internal */
export function createDefinitionStore(outDir: string): DefinitionStore {
  const root = resolve(outDir);
  const toAbsolute = (path: string): string => {
    const absolute = resolve(root, ...path.split('/'));
    const rel = relative(root, absolute);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`Refusing to write outside ${root}: ${path}`);
    }
    return absolute;
  };
  return {
    async read(path) {
      const absolute = toAbsolute(path);
      return existsSync(absolute) ? readFileSync(absolute) : null;
    },
    async write(path, content) {
      const absolute = toAbsolute(path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, content);
    },
    async remove(path) {
      const absolute = toAbsolute(path);
      rmSync(absolute, { force: true });
      removeEmptyParents(dirname(absolute), root);
    },
    async listFolders() {
      if (!existsSync(root)) return [];
      return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    },
    async list(dir) {
      const start = toAbsolute(dir);
      if (!existsSync(start)) return [];
      const files: string[] = [];
      const pending = [start];
      while (pending.length > 0) {
        const current = pending.pop()!;
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const absolute = join(current, entry.name);
          if (entry.isDirectory()) pending.push(absolute);
          else if (entry.isFile()) {
            files.push(relative(root, absolute).split(sep).join('/'));
          }
        }
      }
      return files.sort();
    },
  };
}

function removeEmptyParents(dir: string, root: string): void {
  let current = dir;
  while (current.startsWith(root + sep) && readdirSync(current).length === 0) {
    rmdirSync(current);
    current = dirname(current);
  }
}
