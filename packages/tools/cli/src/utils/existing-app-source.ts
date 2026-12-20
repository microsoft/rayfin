/**
 * `rayfin init` / `npm create @microsoft/rayfin` pointed at an app that
 * already exists: decide whether that app already has code stored, so init
 * pulls it instead of scaffolding a template over a live app.
 */
import { RayfinItemManager } from '../services/fabric/rayfin-item.js';

import {
  acquireFabricTokenForLookup,
  resolveWorkspaceIdByName,
} from './resolve-workspace-name.js';
import { getSourceBinding, type SourceBinding } from './source-api.js';
import { hasNoStoredSource } from './source-freshness.js';

/** What init knows about the app it was pointed at. */
export interface ExistingAppLookup {
  workspaceId?: string;
  itemId?: string;
  /** `--workspace <name>` that has not been resolved to an id yet. */
  workspaceName?: string;
  /** Project name, used as the item display name when no item id is known. */
  projectName?: string;
}

export interface ExistingAppSourceDeps {
  acquireToken(interactive: boolean): Promise<string>;
  resolveWorkspaceId(name: string, token: string): Promise<string>;
  findItemIdByName(
    token: string,
    workspaceId: string,
    displayName: string
  ): Promise<string | undefined>;
  getBinding(
    token: string,
    workspaceId: string,
    itemId: string
  ): Promise<SourceBinding | null>;
}

export type ExistingAppSourceResult =
  /** No existing app, or it has no stored code: scaffold as usual. */
  | { kind: 'none' }
  /** The app already has code: pull it instead of using a template. */
  | {
      kind: 'stored';
      workspaceId: string;
      itemId: string;
      binding: SourceBinding;
    }
  /** An app exists but init could not tell whether it has code. */
  | { kind: 'unknown'; workspaceId?: string; itemId?: string; reason: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Look up the app init was pointed at and report whether it has stored code.
 * Never throws: init falls back to scaffolding a template on `none` and
 * `unknown`.
 */
export async function findExistingAppSource(
  lookup: ExistingAppLookup,
  interactive: boolean,
  deps: ExistingAppSourceDeps
): Promise<ExistingAppSourceResult> {
  if (!lookup.workspaceId && !lookup.workspaceName) return { kind: 'none' };
  if (!lookup.itemId && !lookup.projectName) return { kind: 'none' };

  let token: string;
  try {
    token = await deps.acquireToken(interactive);
  } catch {
    return {
      kind: 'unknown',
      ...(lookup.itemId ? { itemId: lookup.itemId } : {}),
      ...(lookup.workspaceId ? { workspaceId: lookup.workspaceId } : {}),
      reason: 'you are not signed in',
    };
  }

  let workspaceId = lookup.workspaceId;
  let itemId = lookup.itemId;
  try {
    if (!workspaceId) {
      workspaceId = await deps.resolveWorkspaceId(
        lookup.workspaceName as string,
        token
      );
    }
    if (!itemId) {
      itemId = await deps.findItemIdByName(
        token,
        workspaceId,
        lookup.projectName as string
      );
      if (!itemId) return { kind: 'none' };
    }
  } catch (error) {
    return {
      kind: 'unknown',
      ...(workspaceId ? { workspaceId } : {}),
      reason: `could not look up the app (${errorText(error)})`,
    };
  }

  let binding: SourceBinding | null;
  try {
    binding = await deps.getBinding(token, workspaceId, itemId);
  } catch (error) {
    const status = (error as { statusCode?: unknown } | undefined)?.statusCode;
    const reason =
      status === 403
        ? 'you need Write access to the app to get its code'
        : `could not check its stored code (${errorText(error)})`;
    return { kind: 'unknown', workspaceId, itemId, reason };
  }

  if (!binding) return { kind: 'none' };
  if (binding.provider === 'github' || !hasNoStoredSource(binding)) {
    return { kind: 'stored', workspaceId, itemId, binding };
  }
  return { kind: 'none' };
}

/** Production {@link ExistingAppSourceDeps}. */
export const defaultExistingAppSourceDeps: ExistingAppSourceDeps = {
  acquireToken: (interactive) => acquireFabricTokenForLookup({ interactive }),
  resolveWorkspaceId: async (name, token) =>
    (await resolveWorkspaceIdByName(name, { token })).id,
  findItemIdByName: async (token, workspaceId, displayName) =>
    (
      await new RayfinItemManager(token).getRayfinItemByName(
        workspaceId,
        displayName
      )
    )?.id,
  getBinding: (token, workspaceId, itemId) => {
    const items = new RayfinItemManager(token);
    return getSourceBinding({
      itemEndpoint: items.getRayfinItemEndpoint(workspaceId, itemId),
      authorizationHeader: items.getAuthorizationHeader(),
      itemId,
    });
  },
};
