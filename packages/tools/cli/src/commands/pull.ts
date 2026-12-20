/**
 * `rayfin pull` — bring a project up to date with the source stored for a
 * Fabric App, or set up a new copy of it, so a collaborator with Write access
 * can keep building it.
 *
 * - Empty directory: download the stored source (or clone the app's GitHub
 *   repository), bind the project to the item and install dependencies.
 * - Existing project: fast-forward when it has no local edits since its last
 *   sync, otherwise three-way merge the stored source into it.
 */
import { existsSync } from 'fs';
import { mkdir, rm } from 'fs/promises';
import { dirname, join, resolve } from 'path';

import { Command } from 'commander';

import { CliHandledError } from '../errors.js';
import { RayfinItemManager } from '../services/fabric/rayfin-item.js';
import {
  AppSourceHttpError,
  AppSourceManagedByGitHubError,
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
  GitClient,
  gitHubCloneUrl,
  isAccessFailure,
} from '../utils/git-runner.js';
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
import { type SourceBinding, getSourceBinding } from '../utils/source-api.js';
import { hasNoStoredSource, stateForItem } from '../utils/source-freshness.js';
import type { MergeConflict } from '../utils/source-merge.js';
import {
  applyRemoteSource,
  describeConflict,
  describeDroppedPaths,
} from '../utils/source-pull.js';
import {
  readSourceState,
  writeSourceBackup,
  writeSourceState,
} from '../utils/source-state.js';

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

/** Item coordinates plus the token used to reach it. */
export interface PullItemRequest {
  token: string;
  workspaceId: string;
  itemId: string;
}

/** Side-effecting capabilities `runPull` composes; injectable for tests. */
export interface PullDeps {
  acquireToken(
    tenantId: string | undefined,
    interactive: boolean
  ): Promise<string>;
  download(request: PullItemRequest): Promise<DownloadedAppSource>;
  /** Source binding, or `null` when the service has none (older service). */
  getBinding(request: PullItemRequest): Promise<SourceBinding | null>;
  git(cwd: string): GitClient;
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

function itemEndpointFor({ token, workspaceId, itemId }: PullItemRequest) {
  const items = new RayfinItemManager(token);
  return {
    itemEndpoint: items.getRayfinItemEndpoint(workspaceId, itemId),
    authorizationHeader: items.getAuthorizationHeader(),
    itemId,
  };
}

/** Production {@link PullDeps}. */
export const defaultPullDeps: PullDeps = {
  acquireToken: acquireFabricToken,
  download: (request) => downloadAppSource(itemEndpointFor(request)),
  getBinding: (request) => getSourceBinding(itemEndpointFor(request)),
  git: (cwd) => new GitClient(cwd),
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

/** How the project was brought up to date. */
type PullSyncStatus =
  | 'fresh'
  | 'fast-forward'
  | 'merged'
  | 'up-to-date'
  | 'nothing-stored'
  | 'cloned';

interface PullOutcome {
  projectRoot: string;
  status: PullSyncStatus;
  provider: 'onelake' | 'github';
  fileCount: number;
  source: DownloadedAppSource | null;
  revision?: number;
  conflicts: MergeConflict[];
  backup?: string;
  repo?: string;
  /** Remote paths skipped because they are never synced. */
  dropped?: string[];
  /** Install dependencies afterwards (fresh copy or changed manifests). */
  installNeeded: boolean;
}

const DEPENDENCY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);

function touchesDependencies(paths: readonly string[]): boolean {
  return paths.some((path) => DEPENDENCY_FILES.has(path));
}

interface GitHubCoordinates {
  repo?: string;
  branch: string;
  path?: string;
}

function gitHubCoordinates(
  binding: SourceBinding | null,
  error?: AppSourceManagedByGitHubError
): GitHubCoordinates {
  const gh = binding?.github;
  if (gh) {
    return {
      repo: `${gh.owner}/${gh.repo}`,
      branch: gh.branch,
      ...(gh.path ? { path: gh.path } : {}),
    };
  }
  return {
    ...(error?.details.repo ? { repo: error.details.repo } : {}),
    branch: error?.details.branch ?? 'main',
  };
}

async function cloneFromGitHub(
  target: PullTarget,
  coordinates: GitHubCoordinates,
  nonEmpty: boolean,
  isProject: boolean,
  binding: SourceBinding | null,
  mode: OutputMode,
  deps: PullDeps
): Promise<PullOutcome> {
  const repo = coordinates.repo;
  const where = repo ? `github.com/${repo}` : 'a GitHub repository';
  if (nonEmpty) {
    fail(
      mode,
      `This app's code lives in ${where}, not in Fabric.`,
      isProject
        ? `Run 'git pull' in your checkout of ${where} to get the latest code.`
        : `Pull into an empty directory to clone ${where}, or clone it yourself.`
    );
  }
  if (!repo) {
    fail(
      mode,
      "This app's code lives in GitHub, but the service did not say which repository.",
      "Ask the app owner for the repository, or run 'rayfin source status' to see it."
    );
  }
  const [owner, name] = repo.split('/');
  const parent = dirname(target.directory);
  await mkdir(parent, { recursive: true });
  const git = deps.git(parent);
  if (!(await git.isGitAvailable())) {
    fail(
      mode,
      `This app's code lives in ${where}, and cloning it requires git.`,
      "Install git (https://git-scm.com/downloads), then re-run 'rayfin pull'."
    );
  }
  const spinner = createModeAwareSpinner(mode, `Cloning ${where}`, '⬇️', {
    prefix: '[rayfin pull]',
  });
  const result = await git.clone(
    gitHubCloneUrl(owner, name),
    target.directory,
    coordinates.branch
  );
  if (result.code !== 0) {
    spinner.fail(`Could not clone ${where}`);
    if (isAccessFailure(result)) {
      fail(
        mode,
        `This app's code lives in ${where}, and you don't have access to it.`,
        `Ask the app owner for access to ${where} (and sign in with 'gh auth login' or a git credential helper), then re-run 'rayfin pull'.`
      );
    }
    fail(
      mode,
      `git clone failed: ${result.stderr.trim() || `exit ${result.code}`}`,
      "Check your network connection and git setup, then re-run 'rayfin pull'."
    );
  }
  spinner.succeed(`Cloned ${where} (${coordinates.branch})`);

  const projectRoot = coordinates.path
    ? join(target.directory, ...coordinates.path.split('/'))
    : target.directory;
  await writeSourceState(
    projectRoot,
    {
      itemId: target.itemId,
      workspaceId: target.workspaceId,
      provider: 'github',
      revision: binding?.revision ?? 0,
    },
    null
  ).catch(() => undefined);
  return {
    projectRoot,
    status: 'cloned',
    provider: 'github',
    fileCount: 0,
    source: null,
    ...(binding ? { revision: binding.revision } : {}),
    conflicts: [],
    repo,
    installNeeded: true,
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

  const nonEmpty = await isNonEmptyDirectory(target.directory);
  const isProject = existsSync(join(target.directory, 'rayfin', 'rayfin.yml'));
  // An existing project is merged into; anything else non-empty needs --force.
  const mergeMode = nonEmpty && isProject && !options.force;
  if (nonEmpty && !isProject && !options.force) {
    fail(
      mode,
      `${target.directory} is not empty; pulling would overwrite files in it.`,
      'Choose an empty directory, or re-run with --force to overwrite matching files.'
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
  const item: PullItemRequest = {
    token,
    workspaceId: target.workspaceId,
    itemId: target.itemId,
  };

  // Best effort: an older service has no binding and the download still works.
  const binding = await deps.getBinding(item).catch(() => null);

  let outcome: PullOutcome;
  if (binding?.provider === 'github') {
    outcome = await cloneFromGitHub(
      target,
      gitHubCoordinates(binding),
      nonEmpty,
      isProject,
      binding,
      mode,
      deps
    );
  } else {
    const state = mergeMode
      ? stateForItem(await readSourceState(target.directory), target.itemId)
      : undefined;
    if (
      mergeMode &&
      binding &&
      binding.revision > 0 &&
      state?.revision === binding.revision
    ) {
      outcome = {
        projectRoot: target.directory,
        status: 'up-to-date',
        provider: 'onelake',
        fileCount: 0,
        source: null,
        revision: binding.revision,
        conflicts: [],
        installNeeded: false,
      };
    } else if (binding && hasNoStoredSource(binding)) {
      outcome = await recordNothingStored(target, binding, isProject, mode);
    } else {
      outcome = await pullFromOneLake(
        target,
        item,
        binding,
        { nonEmpty, isProject, mergeMode },
        mode,
        deps
      );
    }
  }

  const warnings: string[] = [];
  if (outcome.dropped && outcome.dropped.length > 0) {
    const message = describeDroppedPaths(outcome.dropped);
    warnings.push(message);
    modeWarn(mode, `⚠️  ${message}`);
  }
  let bound = false;
  if (outcome.status !== 'up-to-date' && outcome.status !== 'nothing-stored') {
    try {
      await deps.hydrate({
        projectRoot: outcome.projectRoot,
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
        `   Run 'rayfin up --workspace-id ${target.workspaceId}' from ${outcome.projectRoot} to bind it.`;
      warnings.push(message);
      modeWarn(mode, `⚠️  ${message}`);
    }
  } else {
    bound = true;
  }

  let installed: boolean | null = null;
  if (
    outcome.installNeeded &&
    !options.skipInstall &&
    existsSync(join(outcome.projectRoot, 'package.json'))
  ) {
    installed = await deps.install(outcome.projectRoot, mode);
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
      directory: outcome.projectRoot,
      workspaceId: target.workspaceId,
      itemId: target.itemId,
      fileCount: outcome.fileCount,
      sync: outcome.status,
      provider: outcome.provider,
      revision: outcome.revision ?? null,
      ...(outcome.repo ? { repo: outcome.repo } : {}),
      conflicts: outcome.conflicts,
      backup: outcome.backup ?? null,
      source: outcome.source
        ? {
            sizeBytes: outcome.source.zip.byteLength,
            sha256: outcome.source.sha256 ?? null,
            deploymentId: outcome.source.deploymentId ?? null,
            uploadedAt: outcome.source.uploadedAt ?? null,
          }
        : null,
      bound,
      dependenciesInstalled: installed,
      warnings,
    });
    return;
  }

  renderOutcome(outcome, bound, mode);
}

async function pullFromOneLake(
  target: PullTarget,
  item: PullItemRequest,
  binding: SourceBinding | null,
  layout: { nonEmpty: boolean; isProject: boolean; mergeMode: boolean },
  mode: OutputMode,
  deps: PullDeps
): Promise<PullOutcome> {
  const downloadSpinner = createModeAwareSpinner(
    mode,
    'Downloading app source',
    '⬇️',
    { prefix: '[rayfin pull]' }
  );
  let source: DownloadedAppSource;
  try {
    source = await deps.download(item);
  } catch (error) {
    if (error instanceof AppSourceManagedByGitHubError) {
      downloadSpinner.succeed("This app's code lives in GitHub");
      return cloneFromGitHub(
        target,
        gitHubCoordinates(binding, error),
        layout.nonEmpty,
        layout.isProject,
        binding,
        mode,
        deps
      );
    }
    if (
      error instanceof AppSourceHttpError &&
      error.statusCode === 404 &&
      binding?.provider === 'onelake' &&
      binding.revision > 0
    ) {
      // The source doc exists (e.g. after moving back from GitHub) but holds
      // no snapshot yet.
      downloadSpinner.succeed('No source snapshot is stored yet');
      return recordNothingStored(target, binding, layout.isProject, mode);
    }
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
  const revision = source.revision ?? binding?.revision;

  let outcome: PullOutcome;
  if (layout.mergeMode) {
    let applied;
    try {
      applied = await applyRemoteSource(target.directory, source.zip);
    } catch (error) {
      const hint =
        error instanceof UnsafeArchiveError
          ? 'The stored archive was refused for safety and nothing was written. Redeploy the app to replace it.'
          : 'Check that the project directory is writable, then re-run rayfin pull.';
      fail(
        mode,
        `Could not merge app source: ${error instanceof Error ? error.message : String(error)}`,
        hint,
        error
      );
    }
    outcome = {
      projectRoot: target.directory,
      status: applied.status,
      provider: 'onelake',
      fileCount: applied.updated.length,
      source,
      ...(revision !== undefined ? { revision } : {}),
      conflicts: applied.conflicts,
      backup: applied.backup,
      dropped: applied.dropped,
      installNeeded: touchesDependencies([
        ...applied.updated,
        ...applied.conflicts.map((conflict) => conflict.path),
      ]),
    };
  } else {
    let backup: string | undefined;
    if (layout.nonEmpty && layout.isProject) {
      backup = await writeSourceBackup(target.directory).catch(() => undefined);
    }
    let files: string[];
    let dropped: string[] = [];
    let created: string | undefined;
    try {
      created = await mkdir(target.directory, { recursive: true });
      files = await extractZipSafely(source.zip, target.directory, {
        onDropped: (paths) => (dropped = paths),
      });
    } catch (error) {
      // Leave no empty or half-written folder behind if pull created it.
      if (created) await rm(created, { recursive: true, force: true });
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
    modeLog(
      mode,
      `✅ Extracted ${files.length} files into ${target.directory}`
    );
    outcome = {
      projectRoot: target.directory,
      status: 'fresh',
      provider: 'onelake',
      fileCount: files.length,
      source,
      ...(revision !== undefined ? { revision } : {}),
      conflicts: [],
      ...(backup ? { backup } : {}),
      dropped,
      installNeeded: true,
    };
  }

  if (revision !== undefined) {
    await writeSourceState(
      target.directory,
      {
        itemId: target.itemId,
        workspaceId: target.workspaceId,
        provider: 'onelake',
        revision,
        ...(source.sha256 ? { sha256: source.sha256 } : {}),
      },
      source.zip
    ).catch((error: unknown) => {
      modeWarn(
        mode,
        `⚠️  Could not record the pulled revision (${error instanceof Error ? error.message : String(error)}); 'rayfin up' may ask you to pull again.`
      );
    });
  }
  return outcome;
}

/**
 * The app has a OneLake source record (a non-zero revision) with no snapshot, e.g.
 * right after moving back from GitHub. Record that revision as the base so
 * the next `rayfin up` from this project stores the first snapshot.
 */
async function recordNothingStored(
  target: PullTarget,
  binding: SourceBinding,
  isProject: boolean,
  mode: OutputMode
): Promise<PullOutcome> {
  if (!isProject) {
    fail(
      mode,
      `There is nothing to pull yet: this app stores its source in OneLake, but no snapshot has been stored (revision ${binding.revision}).`,
      "Run 'rayfin up' from a copy of the project to store it, then pull again."
    );
  }
  await writeSourceState(
    target.directory,
    {
      itemId: target.itemId,
      workspaceId: target.workspaceId,
      provider: 'onelake',
      revision: binding.revision,
    },
    null
  ).catch((error: unknown) => {
    modeWarn(
      mode,
      `⚠️  Could not record the source revision (${error instanceof Error ? error.message : String(error)}); 'rayfin up' may ask you to pull again.`
    );
  });
  return {
    projectRoot: target.directory,
    status: 'nothing-stored',
    provider: 'onelake',
    fileCount: 0,
    source: null,
    revision: binding.revision,
    conflicts: [],
    installNeeded: false,
  };
}

function renderOutcome(
  outcome: PullOutcome,
  bound: boolean,
  mode: OutputMode
): void {
  if (outcome.status === 'nothing-stored') {
    modeLog(
      mode,
      `✅ Nothing to pull yet: no source snapshot is stored for this app (revision ${outcome.revision ?? 0}).\n` +
        "   Run 'rayfin up' from this project to store your copy."
    );
    return;
  }
  if (outcome.status === 'up-to-date') {
    modeLog(
      mode,
      `✅ Already up to date with the stored source (revision ${outcome.revision ?? 0}).`
    );
    return;
  }
  if (outcome.status === 'fast-forward') {
    modeLog(
      mode,
      `✅ Fast-forwarded ${outcome.fileCount} file(s) to revision ${outcome.revision ?? '?'}`
    );
  } else if (outcome.status === 'merged') {
    modeLog(
      mode,
      `✅ Merged the stored source (revision ${outcome.revision ?? '?'}) into your changes: ${outcome.fileCount} file(s) updated`
    );
  }
  if (outcome.backup) {
    modeLog(mode, `   Backup of your previous files: ${outcome.backup}`);
  }
  if (outcome.conflicts.length > 0) {
    modeWarn(
      mode,
      `\n⚠️  ${outcome.conflicts.length} file(s) need your attention:`
    );
    for (const conflict of outcome.conflicts) {
      modeWarn(mode, `   • ${describeConflict(conflict)}`);
    }
    modeWarn(
      mode,
      "   Resolve them, check the app with 'rayfin dev', then run 'rayfin up'."
    );
  }

  if (outcome.status === 'fresh' || outcome.status === 'cloned') {
    modeLog(mode, `\n🎉 Pulled the app source into ${outcome.projectRoot}`);
    if (outcome.status === 'fresh') {
      modeLog(
        mode,
        '   Secrets and local .env values are not stored with the source; set any your app needs before running it.'
      );
    } else {
      modeLog(
        mode,
        `   This app's code lives in github.com/${outcome.repo}; commit and push your changes there.`
      );
    }
  }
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
    'Get the latest stored source of an app: set up a new copy, or merge newer changes into this project (requires Write access)'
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
    'Overwrite files instead of merging (a backup of an existing project is kept in rayfin/.source/backups; files not in the stored source are kept)',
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
