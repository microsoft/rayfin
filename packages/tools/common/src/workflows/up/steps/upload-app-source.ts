/**
 * `up` workflow step: store the project source with the static deploy.
 *
 * Runs only after a successful static deploy. Never throws: source storage is
 * best-effort, so a host rejection is folded into a `failed` outcome and the
 * workflow turns it into a warning. A host without the capability yields a
 * `skipped` outcome.
 */
import type { RayfinConfig } from '../../../config/index.js';
import type { WorkloadTarget } from '../../../external/fabric/index.js';
import type {
  AppSourceUploadOutcome,
  SourcePlan,
  SourcePreflightResult,
  StaticHostingService,
} from '../../../services/static-hosting/index.js';
import type { Step } from '../../types.js';

/** Inputs for {@link uploadAppSource}. */
export interface UploadAppSourceInput {
  /** Resolved workload coordinates for the deployed item. */
  target: WorkloadTarget;
  /** Absolute path to the Rayfin project root. */
  projectRoot: string;
  /** Static deployment id the source belongs to. */
  deploymentId?: string;
  /** Fabric workspace id. */
  workspaceId?: string;
  /** Plan from {@link preflightAppSource}, when the host ran one. */
  plan?: SourcePlan;
}

/** Capabilities {@link uploadAppSource} composes. */
export interface UploadAppSourceDeps {
  staticHosting: StaticHostingService;
}

/** Package and store the project source; resolves an outcome, never rejects. */
export const uploadAppSource: Step<
  UploadAppSourceInput,
  AppSourceUploadOutcome,
  UploadAppSourceDeps
> = async (
  { target, projectRoot, deploymentId, workspaceId, plan },
  { staticHosting }
) => {
  if (!staticHosting.uploadSource) {
    return { status: 'skipped', reason: 'disabled' };
  }
  try {
    return await staticHosting.uploadSource({
      projectRoot,
      itemEndpoint: target.itemEndpoint,
      authorizationHeader: target.authorizationHeader,
      itemId: target.itemId,
      deploymentId,
      ...(workspaceId ? { workspaceId } : {}),
      ...(plan ? { plan } : {}),
    });
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }
};

/** Inputs for {@link preflightAppSource}. */
export interface PreflightAppSourceInput {
  target: WorkloadTarget;
  projectRoot: string;
  config: RayfinConfig;
  workspaceId: string;
  force: boolean;
}

/**
 * Check that the project is not behind the stored source before anything is
 * built or deployed. A host without the capability proceeds unchecked; a
 * rejected check blocks the deploy rather than risk overwriting newer code.
 */
export const preflightAppSource: Step<
  PreflightAppSourceInput,
  SourcePreflightResult,
  UploadAppSourceDeps
> = async (
  { target, projectRoot, config, workspaceId, force },
  { staticHosting }
) => {
  if (!staticHosting.preflightSource) {
    return { status: 'proceed', plan: { provider: 'unchecked' } };
  }
  try {
    return await staticHosting.preflightSource({
      projectRoot,
      config,
      itemEndpoint: target.itemEndpoint,
      authorizationHeader: target.authorizationHeader,
      itemId: target.itemId,
      workspaceId,
      force,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'blocked',
      code: 'source-check-failed',
      message:
        `Could not check whether this app's stored source is newer than yours: ${message}\n` +
        "   Re-run 'rayfin up', pass --force to deploy anyway, or --no-source to skip source storage.",
    };
  }
};

/**
 * Builder-facing warning for an outcome, or `undefined` when the outcome is
 * not worth surfacing (stored, opted out, or not enabled for this item).
 */
export function describeAppSourceUploadWarning(
  outcome: AppSourceUploadOutcome
): string | undefined {
  if (outcome.status === 'failed') {
    return (
      `Your app deployed, but its source could not be stored: ${outcome.message}\n` +
      "   Collaborators can't 'rayfin pull' this version. Re-run 'rayfin up' to retry."
    );
  }
  if (outcome.status === 'conflict') {
    const who = outcome.updatedBy ? ` by ${outcome.updatedBy}` : '';
    const when = outcome.updatedAt ? ` at ${outcome.updatedAt}` : '';
    return (
      `Your app deployed, but its source was not stored: newer source was stored${who}${when} while you deployed.\n` +
      "   Run 'rayfin pull' to merge their changes, then 'rayfin up' again."
    );
  }
  if (outcome.status === 'skipped' && outcome.reason === 'managed-by-github') {
    return (
      "App source was not stored: this app's code lives in GitHub.\n" +
      "   Add a 'source:' block to rayfin.yml (run 'rayfin source status' for the repository)."
    );
  }
  if (outcome.status === 'skipped' && outcome.reason === 'too-large') {
    const mb = (bytes: number | undefined): string =>
      `${((bytes ?? 0) / (1024 * 1024)).toFixed(1)} MB`;
    return (
      `App source was not stored: the packaged source is ${mb(outcome.sizeBytes)}, over the ${mb(outcome.limitBytes)} limit.\n` +
      "   Add large generated or binary files to .gitignore, then re-run 'rayfin up'."
    );
  }
  return undefined;
}
