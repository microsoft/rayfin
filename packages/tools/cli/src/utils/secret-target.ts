import { getFabricSettings } from '../config/constants.js';

import { getAmbientWorkspaceId } from './ambient-env.js';
import { getRemoteEndpoint } from './remote-endpoint-utils.js';

/** Target flags accepted by every `rayfin secret` subcommand. */
export interface SecretTargetOptions {
  /** Value of `--workspace-id`. */
  workspaceId?: string;
  /** Value of `--item-id`. */
  itemId?: string;
}

/** Stable failure codes for {@link resolveSecretTarget}. */
export type SecretTargetErrorCode =
  | 'item-id-required'
  | 'workspace-id-required'
  | 'invalid-workspace-id'
  | 'invalid-item-id'
  | 'no-remote-endpoint';

/** The Rayfin item a `rayfin secret` command reads or writes. */
export type SecretTarget =
  | {
      ok: true;
      /** Fabric item endpoint, the base for the secrets routes. */
      itemEndpoint: string;
      /**
       * `explicit` when the item was named with `--item-id`; `registry` when
       * it came from the deployment `rayfin up` recorded for this project.
       */
      source: 'explicit' | 'registry';
    }
  | {
      ok: false;
      code: SecretTargetErrorCode;
      message: string;
      hint: string;
    };

const GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve which Rayfin item a `rayfin secret` command targets.
 *
 * With `--item-id`, the item is addressed directly. This is how secrets are
 * set on an item this project never deployed: one created in a Test or Prod
 * workspace by a Fabric deployment pipeline, by Git integration, or by a
 * deployment tool. Such an item has its secret names but no values. The
 * workspace comes from `--workspace-id`, or from `RAYFIN_WORKSPACE_ID` when
 * the flag is absent.
 *
 * Without `--item-id`, the target is the deployment `rayfin up` recorded for
 * this project, as before.
 *
 * `--workspace-id` on its own is refused. Falling back to the recorded
 * deployment would write the secret to a different item from the one the
 * caller named.
 */
export function resolveSecretTarget(
  options: SecretTargetOptions = {}
): SecretTarget {
  const itemId = options.itemId?.trim();
  const workspaceFlag = options.workspaceId?.trim();

  if (!itemId) {
    if (workspaceFlag) {
      return {
        ok: false,
        code: 'item-id-required',
        message: '--workspace-id requires --item-id',
        hint: 'Pass --item-id <id> with the ID of the Rayfin item in that workspace, or drop --workspace-id to use the deployment recorded by `rayfin up`.',
      };
    }

    const itemEndpoint = getRemoteEndpoint();
    if (!itemEndpoint) {
      return {
        ok: false,
        code: 'no-remote-endpoint',
        message: 'No remote endpoint configured',
        hint: "Run 'rayfin up' first to deploy your item to Fabric, or pass --workspace-id <id> and --item-id <id> to target an item that already exists.",
      };
    }
    return { ok: true, itemEndpoint, source: 'registry' };
  }

  const workspaceId = workspaceFlag || getAmbientWorkspaceId()?.trim();
  if (!workspaceId) {
    return {
      ok: false,
      code: 'workspace-id-required',
      message: '--item-id requires a workspace',
      hint: 'Pass --workspace-id <id>, or set RAYFIN_WORKSPACE_ID, to the workspace that holds the item.',
    };
  }
  if (!GUID_PATTERN.test(workspaceId)) {
    return {
      ok: false,
      code: 'invalid-workspace-id',
      message: `Workspace ID "${workspaceId}" is not a GUID`,
      hint: 'Use the workspace ID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx), not its name.',
    };
  }
  if (!GUID_PATTERN.test(itemId)) {
    return {
      ok: false,
      code: 'invalid-item-id',
      message: `Item ID "${itemId}" is not a GUID`,
      hint: 'Use the item ID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx), not its name.',
    };
  }

  const apiBaseUrl = getFabricSettings().fabricApiBaseUrl.replace(/\/$/, '');
  return {
    ok: true,
    itemEndpoint: `${apiBaseUrl}/workspaces/${workspaceId}/appBackends/${itemId}`,
    source: 'explicit',
  };
}
