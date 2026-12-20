/**
 * `rayfin source` — see and change where an app's code lives.
 *
 * - `status`: the stored source's provider, revision and last writer, and how
 *   this copy compares with it.
 * - `connect github`: move the app's code to a GitHub repository; `rayfin up`
 *   then records deployed commits instead of storing snapshots.
 * - `disconnect`: move the code back to OneLake snapshots.
 */
import { existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { join, relative } from 'path';

import {
  DEFAULT_SOURCE_BRANCH,
  isValidGitBranch,
  isValidGitHubRepo,
  isValidSourcePath,
  normalizeSourcePath,
  resolveSourceConfig,
} from '@microsoft/rayfin-tools-common/_internal/config';
import type { RayfinConfig } from '@microsoft/rayfin-tools-common/_internal/config';
import type { UploadAppSourceRequest } from '@microsoft/rayfin-tools-common/_internal/services/static-hosting';
import { Command } from 'commander';

import { CliHandledError } from '../errors.js';
import { RayfinItemManager } from '../services/fabric/rayfin-item.js';
import {
  type StoreAppSourceResult,
  storeAppSource,
} from '../utils/app-source.js';
import {
  type RayfinConfigUpdateResult,
  type WriteRayfinConfigUpdatesOptions,
  loadRayfinConfig,
  writeRayfinConfigUpdates,
} from '../utils/config-utils.js';
import {
  getActiveDeployment,
  isDeployedRecord,
} from '../utils/deployments-registry.js';
import { GitClient, gitHubCloneUrl } from '../utils/git-runner.js';
import { acquireFabricToken } from '../utils/hydrate-deployment.js';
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
import { findRayfinProjectRoot } from '../utils/project-utils.js';
import {
  type SourceBinding,
  type SourceBindingUpdate,
  type SourceEndpoint,
  SourceRevisionConflictError,
  getSourceBinding,
  putSourceBinding,
} from '../utils/source-api.js';
import {
  type FreshnessStatus,
  classifyFreshness,
  describeProviderMismatch,
  hasNoStoredSource,
  stateForItem,
} from '../utils/source-freshness.js';
import {
  type SourceState,
  isLocalSourceClean,
  readSourceState,
  writeSourceState,
} from '../utils/source-state.js';

/** Common option bag for `rayfin source` subcommands. */
export interface SourceCommandOptions {
  json?: boolean;
  verbose?: boolean;
  yes?: boolean;
  output?: OutputMode;
}

export interface ConnectGitHubOptions extends SourceCommandOptions {
  repo: string;
  create?: boolean;
  private?: boolean;
  public?: boolean;
  branch?: string;
  path?: string;
}

/** Side-effecting capabilities; injectable for tests. */
export interface SourceCommandDeps {
  acquireToken(
    tenantId: string | undefined,
    interactive: boolean
  ): Promise<string>;
  endpoint(token: string, workspaceId: string, itemId: string): SourceEndpoint;
  getBinding(endpoint: SourceEndpoint): Promise<SourceBinding | null>;
  putBinding(
    endpoint: SourceEndpoint,
    update: SourceBindingUpdate,
    expectedRevision: number
  ): Promise<SourceBinding>;
  store(
    request: UploadAppSourceRequest,
    options: { ifMatch?: string }
  ): Promise<StoreAppSourceResult>;
  git(cwd: string): GitClient;
  loadConfig(projectRoot: string): RayfinConfig | null;
  writeConfig(
    updates: Record<string, unknown>,
    projectRoot: string,
    options?: WriteRayfinConfigUpdatesOptions
  ): RayfinConfigUpdateResult;
}

export const defaultSourceCommandDeps: SourceCommandDeps = {
  acquireToken: acquireFabricToken,
  endpoint(token, workspaceId, itemId) {
    const items = new RayfinItemManager(token);
    return {
      itemEndpoint: items.getRayfinItemEndpoint(workspaceId, itemId),
      authorizationHeader: items.getAuthorizationHeader(),
      itemId,
    };
  },
  getBinding: (endpoint) => getSourceBinding(endpoint),
  putBinding: (endpoint, update, revision) =>
    putSourceBinding(endpoint, update, revision),
  store: (request, options) => storeAppSource(request, options),
  git: (cwd) => new GitClient(cwd),
  loadConfig: (projectRoot) =>
    loadRayfinConfig(projectRoot, { silent: true }) ?? null,
  writeConfig: (updates, projectRoot, options) =>
    writeRayfinConfigUpdates(updates, projectRoot, options),
};

function fail(
  mode: OutputMode,
  command: string,
  message: string,
  hint: string,
  cause?: unknown
): never {
  if (mode === 'json') {
    emitJsonError(mode, message, { command, hint }, cause);
  }
  modeError(mode, `❌ ${message}`);
  modeError(mode, `   ${hint}`);
  throw new CliHandledError(cause ?? new Error(message));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface SourceContext {
  projectRoot: string;
  workspaceId: string;
  itemId: string;
  endpoint: SourceEndpoint;
  binding: SourceBinding;
  config: RayfinConfig | null;
  state: SourceState | undefined;
}

/** Resolve the bound project, authenticate and read the binding. */
async function loadContext(
  command: string,
  options: SourceCommandOptions,
  mode: OutputMode,
  deps: SourceCommandDeps,
  cwd: string
): Promise<SourceContext> {
  let projectRoot: string;
  try {
    projectRoot = findRayfinProjectRoot(cwd, { silent: true });
  } catch {
    fail(
      mode,
      command,
      'No Rayfin project found.',
      "Run this from a Rayfin project, or 'rayfin pull --workspace-id <id> --item-id <id>' to get one."
    );
  }
  const active = getActiveDeployment(projectRoot);
  if (!active || !isDeployedRecord(active.record)) {
    fail(
      mode,
      command,
      'This project is not deployed yet, so no source is stored for it.',
      "Run 'rayfin up' to deploy it first."
    );
  }
  const { workspaceId, itemId, tenantId } = active.record;
  const interactive = mode === 'interactive' && isInteractive(options);
  let token: string;
  try {
    token = await deps.acquireToken(tenantId, interactive);
  } catch (error) {
    fail(
      mode,
      command,
      'Fabric authentication failed.',
      `Run 'rayfin login', then re-run 'rayfin ${command}'.`,
      error
    );
  }
  const endpoint = deps.endpoint(token, workspaceId, itemId);
  let binding: SourceBinding | null;
  try {
    binding = await deps.getBinding(endpoint);
  } catch (error) {
    fail(
      mode,
      command,
      `Could not read this app's source status: ${errorText(error)}`,
      'Check your network connection and access to the workspace, then try again.',
      error
    );
  }
  if (!binding) {
    fail(
      mode,
      command,
      'This app’s service does not track source revisions yet.',
      "Deploy with 'rayfin up' to store the source; source connections become available once the service supports them."
    );
  }
  let config: RayfinConfig | null = null;
  try {
    config = deps.loadConfig(projectRoot);
  } catch {
    config = null;
  }
  return {
    projectRoot,
    workspaceId,
    itemId,
    endpoint,
    binding,
    config,
    state: stateForItem(await readSourceState(projectRoot), itemId),
  };
}

async function oneLakeFreshness(ctx: SourceContext): Promise<FreshnessStatus> {
  return classifyFreshness({
    serverRevision: ctx.binding.revision,
    localRevision: ctx.state?.revision,
    isLocalClean: () => isLocalSourceClean(ctx.projectRoot),
    nothingStored: hasNoStoredSource(ctx.binding),
  });
}

// ── status ───────────────────────────────────────────────────────────

interface GitHubLocalStatus {
  head?: string;
  includesDeployed?: boolean;
  uncommitted?: boolean;
  unpushed?: boolean;
  error?: string;
}

async function gitHubLocalStatus(
  ctx: SourceContext,
  deps: SourceCommandDeps
): Promise<GitHubLocalStatus> {
  const git = deps.git(ctx.projectRoot);
  try {
    if (!(await git.isGitAvailable())) return { error: 'git is not installed' };
    if (!(await git.isRepository())) {
      return { error: 'this folder is not a git checkout' };
    }
    const head = await git.headCommit();
    const deployed = ctx.binding.github?.deployedCommit;
    const includesDeployed =
      head && deployed
        ? (await git.hasCommit(deployed)) &&
          (await git.isAncestor(deployed, 'HEAD'))
        : undefined;
    const status = await git.status(
      'origin',
      ctx.binding.github?.branch ?? DEFAULT_SOURCE_BRANCH
    );
    return {
      ...(head ? { head } : {}),
      ...(includesDeployed !== undefined ? { includesDeployed } : {}),
      uncommitted: status.uncommitted,
      unpushed: status.unpushed,
    };
  } catch (error) {
    return { error: errorText(error) };
  }
}

const FRESHNESS_TEXT: Record<FreshnessStatus, string> = {
  'up-to-date': 'up to date',
  'fast-forward': "behind (no local changes) — run 'rayfin pull'",
  diverged: "behind, with local changes — run 'rayfin pull' to merge",
};

export async function runSourceStatus(
  options: SourceCommandOptions,
  deps: SourceCommandDeps = defaultSourceCommandDeps,
  cwd: string = process.cwd()
): Promise<void> {
  const mode = resolveOutputMode({
    json: options.json,
    output: options.output,
  });
  const ctx = await loadContext('source status', options, mode, deps, cwd);
  const { binding } = ctx;

  let configProblem: string | undefined;
  if (ctx.config) {
    try {
      configProblem = describeProviderMismatch(
        resolveSourceConfig(ctx.config.source),
        binding
      );
    } catch (error) {
      configProblem = `rayfin.yml source block is invalid: ${errorText(error)}`;
    }
  }

  const freshness =
    binding.provider === 'onelake' ? await oneLakeFreshness(ctx) : undefined;
  const gitStatus =
    binding.provider === 'github'
      ? await gitHubLocalStatus(ctx, deps)
      : undefined;

  if (mode === 'json') {
    emitJson({
      status: 'success',
      command: 'source status',
      provider: binding.provider,
      revision: binding.revision,
      sourceAvailable: binding.sourceAvailable ?? null,
      updatedBy: binding.updatedBy ?? null,
      updatedAt: binding.updatedAt ?? null,
      github: binding.github ?? null,
      local: {
        revision: ctx.state?.revision ?? null,
        syncedAt: ctx.state?.syncedAt ?? null,
        ...(freshness ? { freshness } : {}),
        ...(gitStatus ? { git: gitStatus } : {}),
      },
      ...(configProblem ? { configProblem } : {}),
    });
    return;
  }

  if (binding.provider === 'github' && binding.github) {
    const gh = binding.github;
    modeLog(mode, `🗂️  App source: GitHub — github.com/${gh.owner}/${gh.repo}`);
    modeLog(
      mode,
      `   Branch: ${gh.branch}${gh.path ? `, path: ${gh.path}` : ''}`
    );
    if (gh.deployedCommit) {
      modeLog(
        mode,
        `   Deployed commit: ${gh.deployedCommit.slice(0, 12)}${gh.dirty ? ' (deployed with uncommitted changes)' : ''}`
      );
    }
  } else {
    modeLog(mode, `🗂️  App source: stored in OneLake`);
    modeLog(
      mode,
      binding.revision === 0
        ? '   Revision: none stored yet'
        : hasNoStoredSource(binding)
          ? `   Revision: ${binding.revision} (no snapshot stored yet; the next 'rayfin up' stores one)`
          : `   Revision: ${binding.revision}`
    );
  }
  if (binding.updatedBy || binding.updatedAt) {
    modeLog(
      mode,
      `   Last updated${binding.updatedBy ? ` by ${binding.updatedBy}` : ''}${binding.updatedAt ? ` at ${binding.updatedAt}` : ''}`
    );
  }
  if (freshness) {
    modeLog(mode, `   This copy: ${FRESHNESS_TEXT[freshness]}`);
  }
  if (gitStatus) {
    if (gitStatus.error) {
      modeWarn(mode, `   This copy: could not check (${gitStatus.error})`);
    } else {
      if (gitStatus.includesDeployed === false) {
        modeWarn(
          mode,
          "   This copy: behind the deployed commit — run 'git pull'"
        );
      } else {
        modeLog(mode, '   This copy: includes the deployed commit');
      }
      if (gitStatus.uncommitted || gitStatus.unpushed) {
        modeLog(
          mode,
          `   Local changes: ${[gitStatus.uncommitted ? 'uncommitted' : '', gitStatus.unpushed ? 'unpushed' : ''].filter(Boolean).join(', ')}`
        );
      }
    }
  }
  if (configProblem) {
    modeWarn(mode, `⚠️  ${configProblem}`);
  }
}

// ── connect github ───────────────────────────────────────────────────

const REQUIRED_GITIGNORE = ['node_modules/', '.env', 'rayfin/.source/'];

/** Make sure `.gitignore` keeps dependencies, secrets and sync state out. */
export async function ensureGitignore(projectRoot: string): Promise<boolean> {
  const path = join(projectRoot, '.gitignore');
  const existing = existsSync(path) ? await readFile(path, 'utf8') : '';
  const lines = new Set(
    existing.split(/\r?\n/).map((line) => line.trim().replace(/^\//, ''))
  );
  const missing = REQUIRED_GITIGNORE.filter(
    (entry) => !lines.has(entry) && !lines.has(entry.replace(/\/$/, ''))
  );
  if (missing.length === 0) return false;
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  await writeFile(path, `${existing}${prefix}${missing.join('\n')}\n`);
  return true;
}

function toPosix(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).join('/');
}

export async function runSourceConnectGitHub(
  options: ConnectGitHubOptions,
  deps: SourceCommandDeps = defaultSourceCommandDeps,
  cwd: string = process.cwd()
): Promise<void> {
  const command = 'source connect github';
  const mode = resolveOutputMode({
    json: options.json,
    output: options.output,
  });
  const repo = options.repo?.trim() ?? '';
  const branch = options.branch?.trim() || DEFAULT_SOURCE_BRANCH;
  if (!isValidGitHubRepo(repo)) {
    fail(
      mode,
      command,
      `'${repo}' is not a GitHub repository name.`,
      'Pass --repo <owner>/<name>, for example --repo contoso/sales-app.'
    );
  }
  if (!isValidGitBranch(branch)) {
    fail(
      mode,
      command,
      `'${branch}' is not a valid branch name.`,
      'Pass --branch <name>.'
    );
  }
  if (options.private && options.public) {
    fail(
      mode,
      command,
      '--private and --public cannot be combined.',
      'Pass one of them (repositories are private by default).'
    );
  }
  if (options.path !== undefined && !isValidSourcePath(options.path)) {
    fail(
      mode,
      command,
      `'${options.path}' is not a valid repository path.`,
      'Pass --path as a relative folder inside the repository, for example apps/sales.'
    );
  }
  const [owner, name] = repo.split('/');

  const ctx = await loadContext(command, options, mode, deps, cwd);
  if (ctx.binding.provider === 'github') {
    const current = ctx.binding.github
      ? `github.com/${ctx.binding.github.owner}/${ctx.binding.github.repo}`
      : 'GitHub';
    fail(
      mode,
      command,
      `This app's code already lives in ${current}.`,
      "Run 'rayfin source disconnect' first to move it to another repository."
    );
  }
  const freshness = await oneLakeFreshness(ctx);
  if (freshness !== 'up-to-date') {
    fail(
      mode,
      command,
      'Your copy is behind the source stored for this app.',
      "Run 'rayfin pull' to bring in the latest changes, then connect again."
    );
  }

  const git = deps.git(ctx.projectRoot);
  if (!(await git.isGitAvailable())) {
    fail(
      mode,
      command,
      'Connecting to GitHub requires git.',
      'Install git (https://git-scm.com/downloads), then try again.'
    );
  }
  if (options.create && !(await git.isGhAvailable())) {
    fail(
      mode,
      command,
      '--create needs the GitHub CLI (gh) to create the repository.',
      "Install gh (https://cli.github.com) and run 'gh auth login', or create the repository yourself and omit --create."
    );
  }

  const steps: string[] = [];
  try {
    // Work out where the project sits inside the repository.
    let path = normalizeSourcePath(options.path);
    if (await git.isRepository()) {
      const inRepo = toPosix(relative(await git.topLevel(), ctx.projectRoot));
      if (path !== undefined && path !== inRepo) {
        fail(
          mode,
          command,
          `--path ${path} does not match where this project sits in its git repository (${inRepo || 'the root'}).`,
          inRepo ? `Pass --path ${inRepo}, or omit --path.` : 'Omit --path.'
        );
      }
      path = inRepo || undefined;
    } else {
      if (path !== undefined) {
        fail(
          mode,
          command,
          '--path is for projects inside an existing git repository, and this folder is not one.',
          'Omit --path to make this project the root of the repository.'
        );
      }
      await git.init(branch);
      steps.push('Initialized a git repository');
    }

    if (await ensureGitignore(ctx.projectRoot)) {
      steps.push('Updated .gitignore');
    }
    // Sync state committed before it was ignored would otherwise stay tracked.
    await git.untrack('rayfin/.source');
    await git.addAll();
    const appName = ctx.config?.id ?? 'app';
    if (await git.commit(`Import ${appName} from Fabric`)) {
      steps.push(`Committed "Import ${appName} from Fabric"`);
    }

    const url = gitHubCloneUrl(owner, name);
    if (options.create) {
      const created = await git.createGitHubRepo(
        repo,
        options.public ? 'public' : 'private'
      );
      if (created.code !== 0) {
        fail(
          mode,
          command,
          `Could not create github.com/${repo}: ${created.stderr.trim() || `exit ${created.code}`}`,
          "Check 'gh auth status' and that the name is free, or create the repository yourself and omit --create."
        );
      }
      steps.push(`Created github.com/${repo}`);
    }
    const existingRemote = await git.getRemoteUrl();
    if (
      existingRemote &&
      !existingRemote
        .toLowerCase()
        .replace(/\.git$/, '')
        .endsWith(repo.toLowerCase())
    ) {
      fail(
        mode,
        command,
        `This repository's origin is ${existingRemote}, not github.com/${repo}.`,
        `Pass --repo matching origin, or change origin with 'git remote set-url origin ${url}'.`
      );
    }
    if (!existingRemote) await git.setRemote(url);
    const pushSpinner = createModeAwareSpinner(
      mode,
      `Pushing to github.com/${repo}`,
      '⬆️',
      { prefix: '[rayfin source]' }
    );
    try {
      await git.push(branch);
    } catch (error) {
      pushSpinner.fail(`Could not push to github.com/${repo}`);
      throw error;
    }
    pushSpinner.succeed(`Pushed to github.com/${repo} (${branch})`);

    const binding = await deps.putBinding(
      ctx.endpoint,
      {
        provider: 'github',
        github: { owner, repo: name, branch, ...(path ? { path } : {}) },
      },
      ctx.binding.revision
    );
    steps.push(`Connected the app to github.com/${repo}`);

    const removed = deps.writeConfig({}, ctx.projectRoot, {
      removePaths: [['source']],
    });
    const written =
      removed.status === 'updated'
        ? deps.writeConfig(
            {
              source: {
                provider: 'github',
                github: { repo, branch, ...(path ? { path } : {}) },
              },
            },
            ctx.projectRoot
          )
        : removed;
    const warnings: string[] = [];
    if (written.status === 'failed') {
      warnings.push(
        `Could not record the connection in rayfin.yml (${written.error}). Add source: { provider: github, github: { repo: ${repo}, branch: ${branch} } } to rayfin/rayfin.yml yourself.`
      );
    } else {
      try {
        await git.addAll();
        if (await git.commit('Record app source location in rayfin.yml')) {
          await git.push(branch);
        }
        steps.push('Recorded the connection in rayfin.yml');
      } catch (error) {
        warnings.push(
          `Updated rayfin.yml, but could not commit and push it (${errorText(error)}). Commit and push it yourself.`
        );
      }
    }
    await writeSourceState(
      ctx.projectRoot,
      {
        itemId: ctx.itemId,
        workspaceId: ctx.workspaceId,
        provider: 'github',
        revision: binding.revision,
      },
      null
    ).catch(() => undefined);

    if (mode === 'json') {
      emitJson({
        status: 'success',
        command,
        provider: 'github',
        repo,
        branch,
        path: path ?? null,
        revision: binding.revision,
        steps,
        warnings,
      });
      return;
    }
    for (const step of steps) modeLog(mode, `✅ ${step}`);
    for (const warning of warnings) modeWarn(mode, `⚠️  ${warning}`);
    modeLog(mode, `\n🎉 This app's code now lives in github.com/${repo}.`);
    modeLog(
      mode,
      "   • Commit and push as usual; 'rayfin up' records which commit is deployed"
    );
    modeLog(
      mode,
      "   • Collaborators get the code with 'rayfin pull' (they need access to the repository)"
    );
  } catch (error) {
    if (error instanceof CliHandledError) throw error;
    if (error instanceof SourceRevisionConflictError) {
      fail(
        mode,
        command,
        'Someone deployed newer source while you were connecting, so the app was not moved.',
        "Run 'rayfin pull', then connect again. Your commits are already in GitHub.",
        error
      );
    }
    fail(
      mode,
      command,
      `Could not connect to github.com/${repo}: ${errorText(error)}`,
      steps.length > 0
        ? `Completed so far: ${steps.join('; ')}. Fix the problem above and run the command again.`
        : 'Fix the problem above and run the command again.',
      error
    );
  }
}

// ── disconnect ───────────────────────────────────────────────────────

export async function runSourceDisconnect(
  options: SourceCommandOptions,
  deps: SourceCommandDeps = defaultSourceCommandDeps,
  cwd: string = process.cwd()
): Promise<void> {
  const command = 'source disconnect';
  const mode = resolveOutputMode({
    json: options.json,
    output: options.output,
  });
  const ctx = await loadContext(command, options, mode, deps, cwd);
  if (ctx.binding.provider !== 'github') {
    fail(
      mode,
      command,
      "This app's code is already stored in OneLake.",
      "Run 'rayfin source status' to see where it lives."
    );
  }
  const repoLabel = ctx.binding.github
    ? `github.com/${ctx.binding.github.owner}/${ctx.binding.github.repo}`
    : 'GitHub';
  const branch = ctx.binding.github?.branch ?? DEFAULT_SOURCE_BRANCH;

  const git = deps.git(ctx.projectRoot);
  if (!(await git.isGitAvailable()) || !(await git.isRepository())) {
    fail(
      mode,
      command,
      `Run this from a git checkout of ${repoLabel}.`,
      "Clone the repository (or run 'rayfin pull' in an empty folder), then disconnect from there."
    );
  }
  let status;
  try {
    status = await git.status('origin', branch);
  } catch (error) {
    fail(
      mode,
      command,
      `Could not read the git status of this checkout: ${errorText(error)}`,
      'Fix the problem above and try again.',
      error
    );
  }
  if (status.uncommitted || status.unpushed) {
    fail(
      mode,
      command,
      `This checkout has ${status.uncommitted ? 'uncommitted changes' : `commits not pushed to origin/${branch}`}.`,
      `Commit and push to ${repoLabel} first, so the stored copy matches the repository.`
    );
  }

  let binding: SourceBinding;
  try {
    binding = await deps.putBinding(
      ctx.endpoint,
      { provider: 'onelake' },
      ctx.binding.revision
    );
  } catch (error) {
    fail(
      mode,
      command,
      error instanceof SourceRevisionConflictError
        ? 'Someone changed this app’s source settings while you were disconnecting.'
        : `Could not disconnect the app from ${repoLabel}: ${errorText(error)}`,
      "Run 'rayfin source status' and try again.",
      error
    );
  }

  const warnings: string[] = [];
  const removed = deps.writeConfig({}, ctx.projectRoot, {
    removePaths: [['source']],
  });
  const restored =
    removed.status === 'updated'
      ? deps.writeConfig({ source: { provider: 'onelake' } }, ctx.projectRoot)
      : removed;
  if (restored.status === 'failed') {
    warnings.push(
      `Could not update the source block in rayfin.yml (${restored.error}); set it to 'source: { provider: onelake }' yourself before the next 'rayfin up'.`
    );
  }

  const spinner = createModeAwareSpinner(mode, 'Storing app source', '🗂️', {
    prefix: '[rayfin source]',
  });
  const stored = await deps.store(
    {
      projectRoot: ctx.projectRoot,
      itemEndpoint: ctx.endpoint.itemEndpoint,
      authorizationHeader: ctx.endpoint.authorizationHeader,
      itemId: ctx.itemId,
      workspaceId: ctx.workspaceId,
    },
    { ifMatch: `"${binding.revision}"` }
  );
  let revision = binding.revision;
  if (stored.outcome.status === 'uploaded') {
    spinner.succeed(`App source stored (${stored.outcome.fileCount} files)`);
    revision = stored.outcome.revision ?? revision;
    await writeSourceState(
      ctx.projectRoot,
      {
        itemId: ctx.itemId,
        workspaceId: ctx.workspaceId,
        provider: 'onelake',
        revision,
        ...(stored.outcome.sha256 ? { sha256: stored.outcome.sha256 } : {}),
      },
      stored.zip ?? null
    ).catch(() => undefined);
  } else {
    spinner.fail('App source was not stored');
    const reason =
      stored.outcome.status === 'failed'
        ? stored.outcome.message
        : stored.outcome.status;
    if (stored.outcome.status === 'conflict') {
      warnings.push(
        `The app now stores its source in OneLake, but someone stored a newer copy before yours. Run 'rayfin pull' in ${ctx.projectRoot} to merge it, then 'rayfin up'.`
      );
    } else {
      // Record the empty OneLake revision as this copy's base so the next
      // `rayfin up` here passes the freshness gate and stores the snapshot.
      await writeSourceState(
        ctx.projectRoot,
        {
          itemId: ctx.itemId,
          workspaceId: ctx.workspaceId,
          provider: 'onelake',
          revision,
        },
        null
      ).catch(() => undefined);
      warnings.push(
        `The app now stores its source in OneLake, but this copy was not stored (${reason}). Run 'rayfin up' in ${ctx.projectRoot} to store it.`
      );
    }
  }

  if (mode === 'json') {
    emitJson({
      status: 'success',
      command,
      provider: 'onelake',
      revision,
      sourceStored: stored.outcome.status === 'uploaded',
      warnings,
    });
    return;
  }
  for (const warning of warnings) modeWarn(mode, `⚠️  ${warning}`);
  modeLog(mode, `\n🎉 This app's code is stored in OneLake again.`);
  modeLog(
    mode,
    `   • ${repoLabel} is no longer updated by 'rayfin up'; commit the rayfin.yml change if you keep using it`
  );
  modeLog(mode, "   • Collaborators get the code with 'rayfin pull'");
}

// ── command wiring ───────────────────────────────────────────────────

function withRoot<T extends SourceCommandOptions>(
  options: T,
  command: Command
): T {
  const root = resolveRootOutputFlags(command);
  return {
    ...options,
    verbose: Boolean(options.verbose) || root.verbose,
    json: Boolean(options.json) || root.json,
    output: root.output,
  };
}

const statusCommand = new Command('status')
  .description(
    "Show where this app's code lives, its stored revision and whether this copy is up to date"
  )
  .option('--json', 'Output the result as JSON', false)
  .option('-y, --yes', 'Run non-interactively (no sign-in prompts)', false)
  .action(async (options: SourceCommandOptions, command: Command) => {
    await runSourceStatus(withRoot(options, command));
  });

const connectGitHubCommand = new Command('github')
  .description(
    "Move this app's code to a GitHub repository; 'rayfin up' then records deployed commits"
  )
  .requiredOption('--repo <owner/name>', 'GitHub repository to use')
  .option('--create', 'Create the repository with the GitHub CLI (gh)', false)
  .option('--private', 'Create the repository as private (the default)')
  .option('--public', 'Create the repository as public')
  .option(
    '--branch <name>',
    'Branch that holds the deployable code',
    DEFAULT_SOURCE_BRANCH
  )
  .option(
    '--path <dir>',
    'Folder of this project inside the repository (for monorepos)'
  )
  .option('--json', 'Output the result as JSON', false)
  .option('-y, --yes', 'Run non-interactively (no sign-in prompts)', false)
  .action(async (options: ConnectGitHubOptions, command: Command) => {
    await runSourceConnectGitHub(withRoot(options, command));
  });

const connectCommand = new Command('connect')
  .description("Connect this app's code to a source control provider")
  .addCommand(connectGitHubCommand);

const disconnectCommand = new Command('disconnect')
  .description(
    "Move this app's code from GitHub back to OneLake (run from a clean, pushed checkout)"
  )
  .option('--json', 'Output the result as JSON', false)
  .option('-y, --yes', 'Run non-interactively (no sign-in prompts)', false)
  .action(async (options: SourceCommandOptions, command: Command) => {
    await runSourceDisconnect(withRoot(options, command));
  });

/** Build the `rayfin source` command group. */
export const sourceCommand = new Command('source')
  .description(
    "See and change where an app's code lives (OneLake snapshots or a GitHub repository)"
  )
  .addCommand(statusCommand)
  .addCommand(connectCommand)
  .addCommand(disconnectCommand);
