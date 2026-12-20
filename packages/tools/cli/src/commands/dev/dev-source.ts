/**
 * App source freshness check at the start of `rayfin dev`: keeps a project
 * with no local edits current with the stored source and tells a Builder
 * with local edits that someone else deployed newer source. Never fails the
 * dev session.
 */
import { RayfinItemManager } from '../../services/fabric/rayfin-item.js';
import { downloadAppSource } from '../../utils/app-source.js';
import {
  getActiveDeployment,
  isDeployedRecord,
} from '../../utils/deployments-registry.js';
import { acquireFabricToken } from '../../utils/hydrate-deployment.js';
import { type OutputMode, modeLog, modeWarn } from '../../utils/output-mode.js';
import { getSourceBinding } from '../../utils/source-api.js';
import {
  type SourceRefreshDeps,
  type SourceRefreshResult,
  describeDroppedPaths,
  refreshSourceIfBehind,
} from '../../utils/source-pull.js';

const CHECK_TIMEOUT_MS = 15_000;

/** Builds the remote reads for the active deployment, or `undefined`. */
export type DevSourceDepsFactory = (
  projectRoot: string
) => Promise<
  { deps: SourceRefreshDeps; itemId: string; workspaceId: string } | undefined
>;

const defaultDepsFactory: DevSourceDepsFactory = async (projectRoot) => {
  const active = getActiveDeployment(projectRoot);
  if (!active || !isDeployedRecord(active.record)) return undefined;
  const { workspaceId, itemId, tenantId } = active.record;
  const token = await acquireFabricToken(tenantId, false);
  const items = new RayfinItemManager(token);
  const endpoint = {
    itemEndpoint: items.getRayfinItemEndpoint(workspaceId, itemId),
    authorizationHeader: items.getAuthorizationHeader(),
    itemId,
  };
  return {
    itemId,
    workspaceId,
    deps: {
      getBinding: () => getSourceBinding(endpoint),
      download: () => downloadAppSource(endpoint),
    },
  };
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('source freshness check timed out')),
        ms
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Run the freshness check and render its result. Skipped in JSON mode so the
 * session's machine output stays unchanged and no files change silently.
 *
 * @returns The check result, or `undefined` when it was skipped or failed.
 */
export async function checkDevSourceFreshness(
  projectRoot: string,
  mode: OutputMode,
  factory: DevSourceDepsFactory = defaultDepsFactory,
  timeoutMs = CHECK_TIMEOUT_MS
): Promise<SourceRefreshResult | undefined> {
  if (mode === 'json') return undefined;
  let result: SourceRefreshResult;
  try {
    result = await withTimeout(
      (async () => {
        const target = await factory(projectRoot);
        if (!target) return { status: 'skipped' } as const;
        return refreshSourceIfBehind(
          projectRoot,
          { itemId: target.itemId, workspaceId: target.workspaceId },
          target.deps
        );
      })(),
      timeoutMs
    );
  } catch {
    // Offline, signed out or an older service: dev works without the check.
    return undefined;
  }
  if (result.status === 'fast-forwarded') {
    modeLog(
      mode,
      `🔄 Updated your copy to the latest deployed source (revision ${result.revision}, ${result.updated.length} file(s) changed). Backup: ${result.backup}`
    );
    if (result.dropped.length > 0) {
      modeWarn(mode, `⚠️  ${describeDroppedPaths(result.dropped)}`);
    }
  } else if (result.status === 'diverged') {
    const who = result.binding.updatedBy
      ? ` by ${result.binding.updatedBy}`
      : '';
    modeWarn(
      mode,
      `⚠️  Someone deployed newer source for this app${who} (revision ${result.binding.revision}), and you have local changes.\n` +
        "   Run 'rayfin pull' to merge their changes before you deploy."
    );
  }
  return result;
}
