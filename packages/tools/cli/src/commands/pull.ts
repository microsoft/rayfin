/**
 * `rayfin pull` — download the source stored with a Fabric App's latest
 * deploy, bind the project to the same item, and install dependencies, so a
 * collaborator with Write access can keep building it.
 */
import { existsSync } from 'fs';
import { mkdir } from 'fs/promises';
import { join, resolve } from 'path';

import { Command } from 'commander';

import { CliHandledError } from '../errors.js';
import { RayfinItemManager } from '../services/fabric/rayfin-item.js';
import {
  AppSourceHttpError,
  type DownloadedAppSource,
  UnsafeArchiveError,
  downloadAppSource,
  extractZipSafely,
  isNonEmptyDirectory,
} from '../utils/app-source.js';
import {
  getActiveDeployment,
  isDeployedRecord,
} from '../utils/deployments-registry.js';
import { formatBytes } from '../utils/format-utils.js';
import {
  type HydrateOptions,
  type HydrateResult,
  acquireFabricToken,
  hydrateDeploymentFromFabric,
} from '../utils/hydrate-deployment.js';
import {
  type OutputMode,
  createModeAwareSpinner,
  emitJson,
  emitJsonError,
  isInteractive,
  modeError,
  modeLog,
  modeWarn,
  resolveOutputMode,
  resolveRootOutputFlags,
} from '../utils/output-mode.js';
import { spawnSafe } from '../utils/platform-utils.js';
import { findRayfinProjectRoot } from '../utils/project-utils.js';

/** Commander option bag for `rayfin pull`, after root-flag merge. */
export interface PullCommandOptions {
  workspaceId?: string;
  itemId?: string;
  tenant?: string;
  force?: boolean;
  skipInstall?: boolean;
  json?: boolean;
  verbose?: boolean;
  yes?: boolean;
  output?: OutputMode;
}

/** Side-effecting capabilities `runPull` composes; injectable for tests. */
export interface PullDeps {
  acquireToken(
    tenantId: string | undefined,
    interactive: boolean
  ): Promise<string>;
  download(request: {
    token: string;
    workspaceId: string;
    itemId: string;
  }): Promise<DownloadedAppSource>;
  hydrate(options: HydrateOptions): Promise<HydrateResult>;
  install(directory: string, mode: OutputMode): Promise<boolean>;
}

function detectPackageManager(directory: string): 'npm' | 'pnpm' | 'yarn' {
  if (existsSync(join(directory, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(directory, 'yarn.lock'))) return 'yarn';
  return 'npm';
}

async function installDependencies(
  directory: string,
  mode: OutputMode
): Promise<boolean> {
  const packageManager = detectPackageManager(directory);
  const spinner = createModeAwareSpinner(
    mode,
    `Installing dependencies with ${packageManager}`,
    '📦',
    { prefix: '[rayfin pull]' }
  );
  return new Promise((resolvePromise) => {
    let stderr = '';
    const child = spawnSafe(packageManager, ['install'], {
      cwd: directory,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    child.on('error', (error) => {
      spinner.fail(`${packageManager} install failed: ${error.message}`);
      resolvePromise(false);
    });
    child.on('close', (code) => {
      if (code === 0) {
        spinner.succeed('Dependencies installed');
        resolvePromise(true);
        return;
      }
      spinner.fail(`${packageManager} install exited with code ${code}`);
      const tail = stderr.trim().split(/\r?\n/).slice(-10).join('\n');
      if (tail) modeError(mode, tail);
      resolvePromise(false);
    });
  });
}

/** Production {@link PullDeps}. */
export const defaultPullDeps: PullDeps = {
  acquireToken: acquireFabricToken,
  async download({ token, workspaceId, itemId }) {
    const items = new RayfinItemManager(token);
    return downloadAppSource({
      itemEndpoint: items.getRayfinItemEndpoint(workspaceId, itemId),
      authorizationHeader: items.getAuthorizationHeader(),
      itemId,
    });
  },
  hydrate: hydrateDeploymentFromFabric,
  install: installDependencies,
};

function fail(
  mode: OutputMode,
  message: string,
  hint: string,
  cause?: unknown
): never {
  if (mode === 'json') {
    emitJsonError(mode, message, { command: 'pull', hint }, cause);
  }
  modeError(mode, `❌ ${message}`);
  modeError(mode, `   ${hint}`);
  throw new CliHandledError(cause ?? new Error(message));
}

interface PullTarget {
  directory: string;
  workspaceId: string;
  itemId: string;
  tenantId?: string;
  boundProject: boolean;
}

function resolvePullTarget(
  directoryArg: string | undefined,
  options: PullCommandOptions,
  mode: OutputMode
): PullTarget {
  const start = resolve(directoryArg ?? process.cwd());
  if (options.workspaceId || options.itemId) {
    if (!options.workspaceId || !options.itemId) {
      fail(
        mode,
        '--workspace-id and --item-id must be passed together.',
        'Pass both to pull a specific app, or neither to pull the app this project is deployed to.'
      );
    }
    return {
      directory: start,
      workspaceId: options.workspaceId,
      itemId: options.itemId,
      tenantId: options.tenant,
      boundProject: false,
    };
  }

  let projectRoot: string;
  try {
    projectRoot = findRayfinProjectRoot(start, { silent: true });
  } catch {
    fail(
      mode,
      'No Rayfin project found to pull into.',
      'Pass --workspace-id <id> and --item-id <id> to pull a specific app into this directory.'
    );
  }
  const active = getActiveDeployment(projectRoot);
  if (!active || !isDeployedRecord(active.record)) {
    fail(
      mode,
      'This project is not bound to a deployed app.',
      'Pass --workspace-id <id> and --item-id <id> to choose the app to pull.'
    );
  }
  return {
    directory: projectRoot,
    workspaceId: active.record.workspaceId,
    itemId: active.record.itemId,
    tenantId: options.tenant ?? active.record.tenantId,
    boundProject: true,
  };
}

/**
 * Execute `rayfin pull`. Resolves on success and throws a handled error on
 * failure, after rendering.
 */
export async function runPull(
  directoryArg: string | undefined,
  options: PullCommandOptions,
  deps: PullDeps = defaultPullDeps
): Promise<void> {
  const mode = resolveOutputMode({
    json: options.json,
    output: options.output,
  });
  const target = resolvePullTarget(directoryArg, options, mode);

  if (!options.force && (await isNonEmptyDirectory(target.directory))) {
    fail(
      mode,
      `${target.directory} is not empty; pulling would overwrite files in it.`,
      target.boundProject
        ? 'Commit or back up your local changes, then re-run with --force to overwrite them with the stored source.'
        : 'Choose an empty directory, or re-run with --force to overwrite matching files.'
    );
  }

  const interactive = mode === 'interactive' && isInteractive(options);
  let token: string;
  try {
    token = await deps.acquireToken(target.tenantId, interactive);
  } catch (error) {
    fail(
      mode,
      'Fabric authentication failed.',
      "Run 'rayfin login', then re-run 'rayfin pull'.",
      error
    );
  }

  const downloadSpinner = createModeAwareSpinner(
    mode,
    'Downloading app source',
    '⬇️',
    { prefix: '[rayfin pull]' }
  );
  let source: DownloadedAppSource;
  try {
    source = await deps.download({
      token,
      workspaceId: target.workspaceId,
      itemId: target.itemId,
    });
  } catch (error) {
    downloadSpinner.fail('Could not download app source');
    if (error instanceof AppSourceHttpError && error.statusCode === 404) {
      fail(
        mode,
        'No source is stored for this app yet.',
        "Ask someone with the project to redeploy it with a newer Rayfin CLI ('rayfin up'), then pull again.",
        error
      );
    }
    if (error instanceof AppSourceHttpError && error.statusCode === 403) {
      fail(
        mode,
        'You need Write access to this app to pull its source.',
        'Ask the app owner to give you Contributor (or higher) access to the workspace, then pull again.',
        error
      );
    }
    fail(
      mode,
      `Could not download app source: ${error instanceof Error ? error.message : String(error)}`,
      "Check your network connection and access to the workspace, then re-run 'rayfin pull'.",
      error
    );
  }
  downloadSpinner.succeed(
    `App source downloaded (${formatBytes(source.zip.byteLength)})`
  );

  let files: string[];
  try {
    await mkdir(target.directory, { recursive: true });
    files = await extractZipSafely(source.zip, target.directory);
  } catch (error) {
    const hint =
      error instanceof UnsafeArchiveError
        ? 'The stored archive was refused for safety and nothing was written. Redeploy the app to replace it.'
        : 'Check that the directory is writable, then re-run with --force.';
    fail(
      mode,
      `Could not extract app source: ${error instanceof Error ? error.message : String(error)}`,
      hint,
      error
    );
  }
  modeLog(mode, `✅ Extracted ${files.length} files into ${target.directory}`);

  const warnings: string[] = [];
  let bound = false;
  try {
    await deps.hydrate({
      projectRoot: target.directory,
      workspaceId: target.workspaceId,
      itemId: target.itemId,
      tenantId: target.tenantId,
      interactive,
    });
    bound = true;
    modeLog(mode, '✅ Bound project to the deployed app');
  } catch (error) {
    const message =
      `Source pulled, but the project could not be bound to the app: ${error instanceof Error ? error.message : String(error)}\n` +
      `   Run 'rayfin up --workspace-id ${target.workspaceId}' from ${target.directory} to bind it.`;
    warnings.push(message);
    modeWarn(mode, `⚠️  ${message}`);
  }

  let installed: boolean | null = null;
  if (
    !options.skipInstall &&
    existsSync(join(target.directory, 'package.json'))
  ) {
    installed = await deps.install(target.directory, mode);
    if (!installed) {
      const message =
        "Dependencies were not installed. Run 'npm install' in the project directory.";
      warnings.push(message);
      modeWarn(mode, `⚠️  ${message}`);
    }
  }

  if (mode === 'json') {
    emitJson({
      status: 'success',
      command: 'pull',
      directory: target.directory,
      workspaceId: target.workspaceId,
      itemId: target.itemId,
      fileCount: files.length,
      source: {
        sizeBytes: source.zip.byteLength,
        sha256: source.sha256 ?? null,
        deploymentId: source.deploymentId ?? null,
        uploadedAt: source.uploadedAt ?? null,
      },
      bound,
      dependenciesInstalled: installed,
      warnings,
    });
    return;
  }

  modeLog(mode, `\n🎉 Pulled the app source into ${target.directory}`);
  modeLog(
    mode,
    '   Secrets and local .env values are not stored with the source; set any your app needs before running it.'
  );
  if (bound) {
    modeLog(mode, "   • Run 'rayfin dev' to develop locally");
    modeLog(
      mode,
      "   • Run 'rayfin up' to deploy your changes to the same app"
    );
  }
}

/** Build the `rayfin pull` command. */
export const pullCommand = new Command('pull')
  .description(
    'Download the source stored with an app’s latest deploy and set the project up to keep building it (requires Write access)'
  )
  .argument(
    '[directory]',
    'Directory to pull into (defaults to the current directory, or the enclosing project root)'
  )
  .option('--workspace-id <id>', 'Fabric workspace GUID of the app to pull')
  .option('--item-id <id>', 'Rayfin item GUID of the app to pull')
  .option('-t, --tenant <id>', 'Entra ID tenant GUID')
  .option(
    '--force',
    'Overwrite files in a non-empty directory (files not in the stored source are kept)',
    false
  )
  .option('--skip-install', 'Do not install dependencies after pulling', false)
  .option('-v, --verbose', 'Enable verbose output', false)
  .option('--json', 'Output the result as JSON', false)
  .option('-y, --yes', 'Run non-interactively (no sign-in prompts)', false)
  .action(
    async (
      directory: string | undefined,
      cmdOptions: PullCommandOptions,
      command: Command
    ) => {
      const root = resolveRootOutputFlags(command);
      await runPull(directory, {
        ...cmdOptions,
        verbose: Boolean(cmdOptions.verbose) || root.verbose,
        json: Boolean(cmdOptions.json) || root.json,
        output: root.output,
      });
    }
  );
