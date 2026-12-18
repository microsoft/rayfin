/**
 * `up` workflow step: store the project source with the static deploy.
 *
 * Runs only after a successful static deploy. Never throws: source storage is
 * best-effort, so a host rejection is folded into a `failed` outcome and the
 * workflow turns it into a warning. A host without the capability yields a
 * `skipped` outcome.
 */
import type { WorkloadTarget } from '../../../external/fabric/index.js';
import type {
  AppSourceUploadOutcome,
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
> = async ({ target, projectRoot, deploymentId }, { staticHosting }) => {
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
    });
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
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
