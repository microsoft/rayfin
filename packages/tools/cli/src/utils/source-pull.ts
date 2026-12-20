/**
 * Bring a project up to date with the stored app source: fast-forward when
 * the project has no local edits since its last sync, otherwise three-way
 * merge. Shared by `rayfin pull` and the `rayfin dev` freshness check.
 */
import { mkdir, unlink, writeFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';

import { type DownloadedAppSource, readZipFiles } from './app-source.js';
import type { SourceBinding } from './source-api.js';
import {
  classifyFreshness,
  hasNoStoredSource,
  stateForItem,
} from './source-freshness.js';
import { type MergeConflict, mergeSourceTrees } from './source-merge.js';
import {
  isLocalSourceClean,
  readBaseFiles,
  readLocalFiles,
  readSourceState,
  sameFiles,
  writeSourceBackup,
  writeSourceState,
} from './source-state.js';

export interface ApplyRemoteSourceResult {
  /** `fast-forward` when the project had no local edits since its base. */
  status: 'fast-forward' | 'merged';
  conflicts: MergeConflict[];
  /** Paths written or deleted from the remote without conflict. */
  updated: string[];
  /** Paths removed because the remote removed them. */
  deleted: string[];
  /** Backup of the project source taken before any change. */
  backup: string;
  /** Remote paths skipped because they are never stored (secrets, VCS, local state). */
  dropped: string[];
}

function toDiskPath(projectRoot: string, rel: string): string {
  return join(resolve(projectRoot), ...rel.split('/'));
}

/**
 * Apply `remoteZip` to the project at `projectRoot` relative to the recorded
 * base (`rayfin/.source/base.zip`; an empty base when none is recorded, so
 * every differing file conflicts). Always writes a backup first.
 */
export async function applyRemoteSource(
  projectRoot: string,
  remoteZip: Buffer,
  options: { now?: Date } = {}
): Promise<ApplyRemoteSourceResult> {
  let dropped: string[] = [];
  const remote = await readZipFiles(remoteZip, {
    onDropped: (paths) => (dropped = paths),
  });
  const local = await readLocalFiles(projectRoot);
  const base = (await readBaseFiles(projectRoot)) ?? new Map<string, Buffer>();
  const clean = base.size > 0 && sameFiles(base, local);

  const backup = await writeSourceBackup(projectRoot, local, options.now);
  const merge = mergeSourceTrees({ base, local, remote });

  for (const [rel, content] of merge.writes) {
    const path = toDiskPath(projectRoot, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  for (const rel of merge.deletes) {
    await unlink(toDiskPath(projectRoot, rel)).catch(() => undefined);
  }

  return {
    status: clean ? 'fast-forward' : 'merged',
    conflicts: merge.conflicts,
    updated: merge.updated,
    deleted: merge.deletes,
    backup,
    dropped,
  };
}

/**
 * Warning for remote files that were not written because they match the
 * always-excluded source patterns.
 */
export function describeDroppedPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 10).join(', ');
  const more = paths.length > 10 ? ` and ${paths.length - 10} more` : '';
  return `Skipped ${paths.length} file(s) in the stored source that are never synced (secrets, VCS or local state): ${shown}${more}`;
}

/** One-line description of a merge conflict for terminal output. */
export function describeConflict(conflict: MergeConflict): string {
  switch (conflict.kind) {
    case 'text':
      return `${conflict.path} — both changed; resolve the <<<<<<< / >>>>>>> markers`;
    case 'binary':
      return `${conflict.path} — both changed; kept yours, theirs is in ${conflict.sidecar ?? `${conflict.path}.remote`}`;
    case 'deleted-locally':
      return `${conflict.path} — you deleted it but it was changed remotely; restored their version`;
    case 'deleted-remotely':
      return `${conflict.path} — deleted remotely but you changed it; kept yours`;
  }
}

/** Remote reads the `rayfin dev` freshness check needs. */
export interface SourceRefreshDeps {
  getBinding(): Promise<SourceBinding | null>;
  download(): Promise<DownloadedAppSource>;
}

export type SourceRefreshResult =
  | { status: 'skipped' | 'up-to-date' }
  | {
      status: 'fast-forwarded';
      revision: number;
      updated: string[];
      backup: string;
      dropped: string[];
    }
  | { status: 'diverged'; binding: SourceBinding };

/**
 * Freshness check run when `rayfin dev` starts: fast-forwards a project with
 * no local edits to the stored source and reports a diverged one. GitHub-mode
 * apps and services without source bindings are skipped. Errors propagate;
 * callers treat them as non-fatal.
 */
export async function refreshSourceIfBehind(
  projectRoot: string,
  item: { itemId: string; workspaceId?: string },
  deps: SourceRefreshDeps
): Promise<SourceRefreshResult> {
  const binding = await deps.getBinding();
  if (!binding || binding.provider !== 'onelake') return { status: 'skipped' };
  const state = stateForItem(await readSourceState(projectRoot), item.itemId);
  const freshness = await classifyFreshness({
    serverRevision: binding.revision,
    localRevision: state?.revision,
    isLocalClean: () => isLocalSourceClean(projectRoot),
    nothingStored: hasNoStoredSource(binding),
  });
  if (freshness === 'up-to-date') return { status: 'up-to-date' };
  if (freshness === 'diverged') return { status: 'diverged', binding };

  const source = await deps.download();
  const revision = source.revision ?? binding.revision;
  const applied = await applyRemoteSource(projectRoot, source.zip);
  await writeSourceState(
    projectRoot,
    {
      itemId: item.itemId,
      ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
      provider: 'onelake',
      revision,
      ...(source.sha256 ? { sha256: source.sha256 } : {}),
    },
    source.zip
  );
  return {
    status: 'fast-forwarded',
    revision,
    updated: applied.updated,
    backup: applied.backup,
    dropped: applied.dropped,
  };
}
