/**
 * `rayfin up` source handling, shared by the workflow host and the legacy
 * command path: the pre-deploy freshness gate (`preflightSource`) and the
 * post-deploy reconciliation (`finalizeSource`) for both OneLake and GitHub
 * source providers.
 */
import type { Diagnostics } from '@microsoft/rayfin-tools-common/_internal/adapters';
import { resolveSourceConfig } from '@microsoft/rayfin-tools-common/_internal/config';
import type {
  AppSourceUploadOutcome,
  SourcePlan,
  SourcePreflightRequest,
  SourcePreflightResult,
  UploadAppSourceRequest,
} from '@microsoft/rayfin-tools-common/_internal/services/static-hosting';

import {
  BASE_SOURCE_REVISION_HEADER,
  storeAppSource,
  type StoreAppSourceResult,
} from './app-source.js';
import { GitClient, type CommandRunner } from './git-runner.js';
import {
  getSourceBinding,
  postSourceCommit,
  putSourceBinding,
  type SourceBinding,
  type SourceEndpoint,
} from './source-api.js';
import {
  describeBehind,
  describeProviderMismatch,
  hasNoStoredSource,
  stateForItem,
} from './source-freshness.js';
import { findConflictMarkers } from './source-merge.js';
import {
  readLocalFiles,
  readSourceState,
  writeSourceState,
  type SourceState,
} from './source-state.js';

export { BASE_SOURCE_REVISION_HEADER };

/** Injectable collaborators for {@link preflightSource} / {@link finalizeSource}. */
export interface SourceSyncDeps {
  getBinding: (endpoint: SourceEndpoint) => Promise<SourceBinding | null>;
  putBinding: typeof putSourceBinding;
  postCommit: typeof postSourceCommit;
  store: (
    request: UploadAppSourceRequest,
    options: { ifMatch?: string }
  ) => Promise<StoreAppSourceResult>;
  readState: (projectRoot: string) => Promise<SourceState | undefined>;
  writeState: typeof writeSourceState;
  git: (cwd: string) => GitClient;
  /** Source files that still hold unresolved `rayfin pull` conflict markers. */
  findConflicts: (projectRoot: string) => Promise<string[]>;
}

export function createSourceSyncDeps(
  options: { diagnostics?: Diagnostics; runner?: CommandRunner } = {}
): SourceSyncDeps {
  const { diagnostics, runner } = options;
  return {
    getBinding: (endpoint) => getSourceBinding(endpoint, { diagnostics }),
    putBinding: (endpoint, update, rev, opts) =>
      putSourceBinding(endpoint, update, rev, { diagnostics, ...opts }),
    postCommit: (endpoint, body, opts) =>
      postSourceCommit(endpoint, body, { diagnostics, ...opts }),
    store: (request, opts) => storeAppSource(request, { diagnostics, ...opts }),
    readState: readSourceState,
    writeState: writeSourceState,
    git: (cwd) => new GitClient(cwd, runner),
    findConflicts: async (projectRoot) =>
      findConflictMarkers(await readLocalFiles(projectRoot)),
  };
}

function blocked(
  code: Extract<SourcePreflightResult, { status: 'blocked' }>['code'],
  message: string
): SourcePreflightResult {
  return { status: 'blocked', code, message };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Decide, before anything is built or deployed, whether this `rayfin up` may
 * proceed and how source is reconciled afterwards.
 */
export async function preflightSource(
  request: SourcePreflightRequest,
  deps: SourceSyncDeps
): Promise<SourcePreflightResult> {
  const local = resolveSourceConfig(request.config.source);
  const endpoint: SourceEndpoint = {
    itemEndpoint: request.itemEndpoint,
    authorizationHeader: request.authorizationHeader,
    itemId: request.itemId,
  };

  let binding: SourceBinding | null;
  try {
    binding = await deps.getBinding(endpoint);
  } catch (error) {
    if (request.force && local.provider === 'onelake') {
      return {
        status: 'proceed',
        plan: { provider: 'onelake', ifMatch: '*' },
        warnings: [
          `Could not read this app's source status (${errorText(error)}); deploying anyway because of --force.`,
        ],
      };
    }
    return blocked(
      'source-check-failed',
      `Could not check whether this app's stored source is newer than yours: ${errorText(error)}\n` +
        "   Re-run 'rayfin up', or pass --force to deploy anyway."
    );
  }

  if (binding === null) {
    // The service predates revision checks: store source as before.
    return { status: 'proceed', plan: { provider: 'unchecked' } };
  }

  const mismatch = describeProviderMismatch(local, binding);
  if (mismatch) return blocked('source-provider-mismatch', mismatch);

  if (local.provider === 'github') {
    return preflightGitHub(request, local.github, binding, deps);
  }

  if (request.force) {
    return { status: 'proceed', plan: { provider: 'onelake', ifMatch: '*' } };
  }

  const conflicted = await deps.findConflicts(request.projectRoot);
  if (conflicted.length > 0) {
    return blocked(
      'source-conflicts',
      `These files still have unresolved merge conflicts from 'rayfin pull':\n` +
        conflicted.map((path) => `   • ${path}`).join('\n') +
        "\n   Resolve the <<<<<<< / >>>>>>> markers, then run 'rayfin up' again (or pass --force to deploy anyway)."
    );
  }

  const state = stateForItem(
    await deps.readState(request.projectRoot),
    request.itemId
  );
  const base =
    hasNoStoredSource(binding) || state?.revision === binding.revision
      ? binding.revision
      : undefined;
  if (base === undefined) {
    return blocked(
      'source-behind',
      describeBehind(
        binding,
        state
          ? undefined
          : { workspaceId: request.workspaceId, itemId: request.itemId }
      )
    );
  }
  return {
    status: 'proceed',
    plan: { provider: 'onelake', ifMatch: `"${base}"`, baseRevision: base },
    deployHeaders: { [BASE_SOURCE_REVISION_HEADER]: String(base) },
  };
}

async function preflightGitHub(
  request: SourcePreflightRequest,
  local: {
    owner: string;
    repo: string;
    branch: string;
    path?: string;
    requireClean: boolean;
  },
  binding: SourceBinding,
  deps: SourceSyncDeps
): Promise<SourcePreflightResult> {
  const repoLabel = `${local.owner}/${local.repo}`;
  const git = deps.git(request.projectRoot);
  if (!(await git.isGitAvailable())) {
    return blocked(
      'source-check-failed',
      `This app's code lives in github.com/${repoLabel}, and deploying it requires git.\n` +
        '   Install git (https://git-scm.com/downloads) and re-run rayfin up.'
    );
  }
  if (!(await git.isRepository())) {
    return blocked(
      'source-provider-mismatch',
      `This app's code lives in github.com/${repoLabel}, but this folder is not a git checkout.\n` +
        `   Clone github.com/${repoLabel} (or run 'rayfin pull' in an empty folder) and deploy from there.`
    );
  }
  const head = await git.headCommit();
  if (!head) {
    return blocked(
      'source-not-clean',
      'This repository has no commits yet.\n   Commit your code, push it, then re-run rayfin up.'
    );
  }

  const warnings: string[] = [];
  let fetched = true;
  try {
    await git.fetch('origin', local.branch);
  } catch (error) {
    fetched = false;
    warnings.push(
      `Could not fetch github.com/${repoLabel} (${errorText(error)}); checked against your last fetch.`
    );
  }

  const deployed = binding.github?.deployedCommit;
  if (deployed && !request.force) {
    const known = await git.hasCommit(deployed);
    const behind = !known || !(await git.isAncestor(deployed, 'HEAD'));
    if (behind) {
      const who = binding.updatedBy ? ` by ${binding.updatedBy}` : '';
      return blocked(
        'source-behind',
        `Production runs commit ${deployed.slice(0, 12)} (deployed${who}), which your checkout does not include.\n` +
          `   Run 'git pull'${fetched ? '' : ' (after fixing access to the repository)'} to bring in those changes, then 'rayfin up' again (or pass --force).`
      );
    }
  }

  let status;
  try {
    status = await git.status('origin', local.branch);
  } catch (error) {
    return blocked(
      'source-check-failed',
      `Could not read the git status of this checkout: ${errorText(error)}`
    );
  }
  const dirty = status.uncommitted || status.unpushed;
  if (dirty) {
    const what = [
      status.uncommitted ? 'uncommitted changes' : undefined,
      status.unpushed
        ? `commits not pushed to origin/${local.branch}`
        : undefined,
    ]
      .filter(Boolean)
      .join(' and ');
    if (local.requireClean && !request.force) {
      return blocked(
        'source-not-clean',
        `This checkout has ${what}, and rayfin.yml sets source.github.requireClean.\n` +
          '   Commit and push your changes, then re-run rayfin up.'
      );
    }
    warnings.push(
      `Deploying with ${what}; the deployed code won't match github.com/${repoLabel}. Commit and push to keep them in sync.`
    );
  }

  const server = binding.github;
  const syncBinding =
    !server ||
    server.branch !== local.branch ||
    (server.path ?? undefined) !== (local.path ?? undefined)
      ? {
          owner: local.owner,
          repo: local.repo,
          branch: local.branch,
          ...(local.path ? { path: local.path } : {}),
        }
      : undefined;

  return {
    status: 'proceed',
    plan: {
      provider: 'github',
      commit: head,
      dirty,
      revision: binding.revision,
      ...(syncBinding ? { syncBinding } : {}),
    },
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Reconcile source after a successful static deploy: store the snapshot
 * (OneLake) or record the deployed commit (GitHub), then update the local
 * sync state. Never rejects.
 */
export async function finalizeSource(
  request: UploadAppSourceRequest,
  deps: SourceSyncDeps
): Promise<AppSourceUploadOutcome> {
  const plan: SourcePlan = request.plan ?? { provider: 'unchecked' };
  if (plan.provider === 'github') {
    return finalizeGitHub(request, plan, deps);
  }

  const stored = await deps.store(request, {
    ...(plan.provider === 'onelake' ? { ifMatch: plan.ifMatch } : {}),
  });
  const outcome = stored.outcome;
  if (
    outcome.status === 'uploaded' &&
    outcome.revision !== undefined &&
    stored.zip
  ) {
    try {
      await deps.writeState(
        request.projectRoot,
        {
          itemId: request.itemId,
          ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
          provider: 'onelake',
          revision: outcome.revision,
          ...(outcome.sha256 ? { sha256: outcome.sha256 } : {}),
        },
        stored.zip
      );
    } catch {
      // The source is stored; a stale local record only costs a later pull.
    }
  }
  return outcome;
}

async function finalizeGitHub(
  request: UploadAppSourceRequest,
  plan: Extract<SourcePlan, { provider: 'github' }>,
  deps: SourceSyncDeps
): Promise<AppSourceUploadOutcome> {
  const endpoint: SourceEndpoint = {
    itemEndpoint: request.itemEndpoint,
    authorizationHeader: request.authorizationHeader,
    itemId: request.itemId,
  };
  try {
    if (plan.syncBinding) {
      await deps.putBinding(
        endpoint,
        { provider: 'github', github: plan.syncBinding },
        plan.revision
      );
    }
    const binding = await deps.postCommit(endpoint, {
      commit: plan.commit,
      dirty: plan.dirty,
      ...(request.deploymentId ? { deploymentId: request.deploymentId } : {}),
    });
    try {
      await deps.writeState(
        request.projectRoot,
        {
          itemId: request.itemId,
          ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
          provider: 'github',
          revision: binding.revision,
        },
        null
      );
    } catch {
      // Recording the commit succeeded; local state is advisory.
    }
    return { status: 'recorded', commit: plan.commit, dirty: plan.dirty };
  } catch (error) {
    return {
      status: 'failed',
      message: `could not record the deployed commit: ${errorText(error)}`,
    };
  }
}
