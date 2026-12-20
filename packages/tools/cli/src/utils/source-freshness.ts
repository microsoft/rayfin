/**
 * Shared freshness check for app source: compares the revision the project
 * last synced with (`rayfin/.source/state.json`) against the server binding
 * and decides whether the local copy is current, can fast-forward, or has
 * diverged. Used by `rayfin up`, `rayfin pull`, `rayfin dev` and
 * `rayfin source status`.
 */
import type { ResolvedSourceConfig } from '@microsoft/rayfin-tools-common/_internal/config';

import type { SourceBinding } from './source-api.js';
import type { SourceState } from './source-state.js';

/**
 * - `up-to-date` — local copy is at the stored revision (or nothing is stored).
 * - `fast-forward` — behind, with no local edits since the last sync.
 * - `diverged` — behind, with local edits (or no known base).
 */
export type FreshnessStatus = 'up-to-date' | 'fast-forward' | 'diverged';

/**
 * Classify freshness from revisions. `localRevision` is `undefined` when the
 * project has no recorded sync for this item. `isLocalClean` is consulted
 * only when the project is behind.
 */
export async function classifyFreshness(input: {
  serverRevision: number;
  localRevision: number | undefined;
  isLocalClean: () => Promise<boolean>;
  /** The server holds no snapshot to be behind (see {@link hasNoStoredSource}). */
  nothingStored?: boolean;
}): Promise<FreshnessStatus> {
  const { serverRevision, localRevision } = input;
  if (serverRevision === 0 || input.nothingStored) return 'up-to-date';
  if (localRevision === serverRevision) return 'up-to-date';
  if (localRevision === undefined) return 'diverged';
  return (await input.isLocalClean()) ? 'fast-forward' : 'diverged';
}

/**
 * True when the app keeps its source in OneLake but no snapshot is stored:
 * revision 0, or a record left empty by moving back from GitHub
 * (`sourceAvailable: false`). Nothing can be pulled, so the project is
 * current at `binding.revision`.
 */
export function hasNoStoredSource(binding: SourceBinding): boolean {
  if (binding.provider !== 'onelake') return false;
  return binding.revision === 0 || binding.sourceAvailable === false;
}

/** State recorded for `itemId`, ignoring state left by another item. */
export function stateForItem(
  state: SourceState | undefined,
  itemId: string
): SourceState | undefined {
  return state && state.itemId === itemId ? state : undefined;
}

function describeWho(binding: SourceBinding): string {
  const by = binding.updatedBy ? ` by ${binding.updatedBy}` : '';
  const at = binding.updatedAt ? ` at ${binding.updatedAt}` : '';
  return `${by}${at}`;
}

/**
 * Message for a project that is behind the stored source. `neverSynced` is
 * set when this copy has no record of any stored revision (e.g. it was
 * started from a template next to an app that already has code), where a
 * merge would mark every differing file as a conflict.
 */
export function describeBehind(
  binding: SourceBinding,
  neverSynced?: { workspaceId: string; itemId: string }
): string {
  if (neverSynced) {
    const who = describeWho(binding);
    return (
      `This app already has code stored (revision ${binding.revision}${who ? `, updated${who}` : ''}), and this folder has never been synced with it.\n` +
      `   To keep building on it, pull it into a new folder: 'rayfin pull <new-folder> --workspace-id ${neverSynced.workspaceId} --item-id ${neverSynced.itemId}'.\n` +
      "   Or run 'rayfin pull' here to merge it (every file that differs is marked as a conflict), or pass --force to replace the stored code with this folder."
    );
  }
  return (
    `This app's stored source (revision ${binding.revision}) was updated${describeWho(binding)} and is newer than your copy.\n` +
    "   Run 'rayfin pull' to merge it, then 'rayfin up' again (or pass --force to overwrite it)."
  );
}

export function gitHubRepoLabel(binding: SourceBinding): string | undefined {
  return binding.github
    ? `${binding.github.owner}/${binding.github.repo}`
    : undefined;
}

/**
 * Check that `rayfin.yml` and the server agree on where the code lives.
 *
 * @returns A Builder-facing error, or `undefined` when they agree. Branch and
 *   path differences are not errors — `rayfin up` syncs them.
 */
export function describeProviderMismatch(
  local: ResolvedSourceConfig,
  binding: SourceBinding
): string | undefined {
  if (binding.provider === 'github') {
    const repo = gitHubRepoLabel(binding) ?? 'a GitHub repository';
    if (local.provider !== 'github') {
      return (
        `This app's code lives in GitHub (github.com/${repo}), not in this folder's copy.\n` +
        `   Clone github.com/${repo} and deploy from there, or run 'rayfin source disconnect' from that checkout to move it back to OneLake.`
      );
    }
    const gh = binding.github;
    if (
      gh &&
      (gh.owner.toLowerCase() !== local.github.owner.toLowerCase() ||
        gh.repo.toLowerCase() !== local.github.repo.toLowerCase())
    ) {
      return (
        `rayfin.yml points at github.com/${local.github.owner}/${local.github.repo}, but this app's code lives in github.com/${repo}.\n` +
        `   Fix the source.github.repo value, or run 'rayfin source connect github --repo ${local.github.owner}/${local.github.repo}' to move the app.`
      );
    }
    return undefined;
  }
  if (local.provider === 'github') {
    return (
      `rayfin.yml says this app's code lives in github.com/${local.github.owner}/${local.github.repo}, but the app stores its source in OneLake.\n` +
      `   Run 'rayfin source connect github --repo ${local.github.owner}/${local.github.repo}' to switch, or remove the source: block from rayfin.yml.`
    );
  }
  return undefined;
}
