/**
 * Static-hosting product-service contract (Layer 3).
 *
 * Validates, builds, packages, and deploys the static frontend configured via
 * `services.staticHosting` in `rayfin.yml`, and persists the resulting hosting
 * URL. Workflows declare this in their `Deps` and compose its operations from
 * steps; the orchestration (validate → build → package → deploy → persist)
 * lives in the workflow, not here.
 *
 * The interface is intentionally fine-grained — each operation maps to one
 * existing capability so the host implementation
 * (`cli/src/rayfin-services/static-hosting.ts`) is a thin delegation. It is
 * Node-free: binary payloads are `Uint8Array` (not Node `Buffer`) so the
 * contract is satisfiable in any host.
 */
import type { RayfinConfig, StaticHostingConfig } from '../../config/index.js';

/** Result of validating the configured static folder. */
export interface StaticFolderValidation {
  /** Whether the configured folder exists. */
  exists: boolean;
  /** Whether the folder is empty (or missing). */
  empty: boolean;
  /** Absolute path the folder resolved to. */
  resolvedPath: string;
  /** Human-readable explanation when validation failed. */
  message?: string;
  /** Number of files found under the folder. */
  fileCount: number;
  /** Total size of those files in bytes. */
  totalSizeBytes: number;
}

/** Outcome of a static deploy request. */
export interface StaticDeployResult {
  /** Whether the deploy succeeded. */
  success: boolean;
  /** Server-assigned deployment id, when provided. */
  deploymentId?: string;
  /** Public hosting URL for the deployed content, when provided. */
  hostingUrl?: string;
  /** Error detail when `success` is `false`; `null` on success. */
  errorMessage: string | null;
}

/** Inputs for {@link StaticHostingService.persistHostingUrl}. */
export interface PersistHostingUrlRequest {
  /** The hosting URL returned by the deploy API. */
  hostingUrl: string;
  /** Current `services` config from `rayfin.yml`. */
  services: RayfinConfig['services'];
  /** Absolute path to the project root (contains `rayfin.yml`). */
  projectRoot: string;
  /** Workspace display name used to locate the deployment record. */
  workspaceName: string;
  /**
   * Optional callback to re-apply updated runtime settings to the backend.
   * When omitted, the backend POST is skipped (only local persistence runs).
   */
  postSettings?: (updatedServices: RayfinConfig['services']) => Promise<void>;
}

/** Facts produced while persisting a deployed static-hosting URL. */
export interface PersistHostingUrlResult {
  /** Whether `rayfin.yml` was updated with the hosting redirect origin. */
  configUpdated: boolean;
  /** Storage key written when the deployment record was patched. */
  workspaceKey?: string;
  /** Non-fatal persistence or runtime-settings advisories. */
  warnings: string[];
}

/** Outcome of writing `services.staticHosting.anonymousAccess` to `rayfin.yml`. */
export type PersistAssetAccessResult =
  { status: 'persisted' } | { status: 'failed'; error: string };

/** Inputs for {@link StaticHostingService.uploadSource}. */
export interface UploadAppSourceRequest {
  /** Absolute path to the Rayfin project root whose source is packaged. */
  projectRoot: string;
  /** Workload item endpoint (the `__private/...` routes hang off it). */
  itemEndpoint: string;
  /** Pre-formatted `Authorization` header value. */
  authorizationHeader: string;
  /** Rayfin item id, sent as the workload resource moniker. */
  itemId: string;
  /** Static deployment id the source belongs to, when the deploy returned one. */
  deploymentId?: string;
  /** Fabric workspace id, recorded in the local source state. */
  workspaceId?: string;
  /**
   * Plan returned by {@link StaticHostingService.preflightSource}. When
   * absent the source is stored unconditionally (no revision check).
   */
  plan?: SourcePlan;
}

/** Inputs for {@link StaticHostingService.preflightSource}. */
export interface SourcePreflightRequest {
  /** Absolute path to the Rayfin project root. */
  projectRoot: string;
  /** Parsed `rayfin.yml`; its `source:` block selects the provider. */
  config: RayfinConfig;
  /** Workload item endpoint (the `__private/...` routes hang off it). */
  itemEndpoint: string;
  /** Pre-formatted `Authorization` header value. */
  authorizationHeader: string;
  /** Rayfin item id, sent as the workload resource moniker. */
  itemId: string;
  /** Fabric workspace id. */
  workspaceId: string;
  /** Skip the freshness gate and overwrite newer stored source. */
  force: boolean;
}

/**
 * How source is reconciled once the static deploy succeeds.
 *
 * - `onelake` — upload a snapshot; `ifMatch` is the `If-Match` value sent
 *   with it (`"<revision>"`, `"0"` or `*`).
 * - `github` — the code lives in GitHub; record the deployed commit.
 * - `unchecked` — the server does not support revision checks; upload a
 *   snapshot unconditionally.
 */
export type SourcePlan =
  | { provider: 'onelake'; ifMatch: string; baseRevision?: number }
  | {
      provider: 'github';
      commit: string;
      dirty: boolean;
      /** Binding revision observed during preflight. */
      revision: number;
      /** Branch/path to write back when `rayfin.yml` diverged from the server. */
      syncBinding?: {
        owner: string;
        repo: string;
        branch: string;
        path?: string;
      };
    }
  | { provider: 'unchecked' };

/** Outcome of {@link StaticHostingService.preflightSource}. */
export type SourcePreflightResult =
  | {
      status: 'proceed';
      plan: SourcePlan;
      /** Extra headers to send with the static deploy request. */
      deployHeaders?: Record<string, string>;
      /** Non-fatal advisories (e.g. uncommitted changes in GitHub mode). */
      warnings?: string[];
    }
  | {
      status: 'blocked';
      /**
       * `source-behind` — newer source is stored; `source-provider-mismatch`
       * — `rayfin.yml` and the server disagree on where the code lives;
       * `source-not-clean` — GitHub mode with `requireClean` and local
       * changes; `source-conflicts` — files still hold `rayfin pull`
       * conflict markers; `source-check-failed` — the check itself failed.
       */
      code:
        | 'source-behind'
        | 'source-provider-mismatch'
        | 'source-not-clean'
        | 'source-conflicts'
        | 'source-check-failed';
      message: string;
    };

/**
 * Outcome of storing the project source alongside a static deploy.
 *
 * Source storage is best-effort: an implementation reports failures here
 * rather than rejecting, so a deploy that already shipped is never failed by
 * it.
 */
export type AppSourceUploadOutcome =
  | {
      status: 'uploaded';
      /** Number of files in the stored archive. */
      fileCount: number;
      /** Compressed archive size in bytes. */
      sizeBytes: number;
      /** Server-reported SHA-256 of the stored archive, when returned. */
      sha256?: string;
      /** Source revision assigned by the server, when returned. */
      revision?: number;
    }
  | {
      status: 'recorded';
      /** Git commit recorded as deployed (GitHub mode). */
      commit: string;
      /** Whether the working tree had uncommitted or unpushed changes. */
      dirty: boolean;
    }
  | {
      status: 'conflict';
      /** Revision currently stored on the server, when reported. */
      currentRevision?: number;
      /** Who stored it, when reported. */
      updatedBy?: string;
      /** When it was stored (ISO 8601), when reported. */
      updatedAt?: string;
    }
  | {
      status: 'skipped';
      /**
       * `disabled` — opted out by the caller; `not-enabled` — the service
       * does not accept source for this item; `too-large` — the archive is
       * over the size limit; `empty` — nothing to package;
       * `managed-by-github` — the item's code lives in GitHub.
       */
      reason:
        | 'disabled'
        | 'not-enabled'
        | 'too-large'
        | 'empty'
        | 'managed-by-github';
      /** Archive size in bytes, when known (set for `too-large`). */
      sizeBytes?: number;
      /** Size limit in bytes, set for `too-large`. */
      limitBytes?: number;
    }
  | { status: 'failed'; message: string };

export interface StaticHostingService {
  /**
   * Validate that the configured static folder exists and contains files.
   *
   * Async so a host whose filesystem access is asynchronous (e.g. the VS Code
   * web host backed by `vscode.workspace.fs`) can satisfy the contract; the
   * CLI host wraps its synchronous util.
   */
  validateFolder(
    projectRoot: string,
    config: StaticHostingConfig
  ): Promise<StaticFolderValidation>;

  /**
   * Run the configured build command. Resolves `true` on success (or when no
   * build command is configured), `false` on failure.
   */
  runBuild(projectRoot: string, config: StaticHostingConfig): Promise<boolean>;

  /**
   * Package the resolved static folder into a ZIP payload. Rejects when the
   * compressed size exceeds the deploy API limit.
   */
  packageFolder(resolvedStaticDir: string): Promise<Uint8Array>;

  /** Deploy a packaged ZIP payload to the remote static-hosting endpoint. */
  deploy(
    pkg: Uint8Array,
    endpoint: string,
    authorizationHeader: string,
    extraHeaders?: Record<string, string>
  ): Promise<StaticDeployResult>;

  /**
   * Package the project source (honoring `.gitignore`, never including
   * dependencies or local secrets) and store it with the item so a
   * collaborator with Write access can pull it. Best-effort: resolves a
   * `failed` or `skipped` outcome instead of rejecting.
   *
   * Optional — a host that cannot read the project tree omits it and the
   * workflow skips source storage.
   */
  uploadSource?(
    request: UploadAppSourceRequest
  ): Promise<AppSourceUploadOutcome>;

  /**
   * Check, before anything is deployed, that the local project is not behind
   * the source stored for the item and that `rayfin.yml` agrees with the
   * server on where the code lives. The returned plan is handed back to
   * {@link uploadSource} after the static deploy.
   *
   * Optional — a host without it stores source unconditionally.
   */
  preflightSource?(
    request: SourcePreflightRequest
  ): Promise<SourcePreflightResult>;

  /**
   * Persist a hosting URL after deployment: register the redirect URI, apply
   * updated settings (when `postSettings` is provided), and record the URL in
   * the deployment registry. Best-effort — local persistence failures do not
   * reject.
   */
  persistHostingUrl(
    request: PersistHostingUrlRequest
  ): Promise<PersistHostingUrlResult>;

  /**
   * Write `services.staticHosting.assetAccess` to `rayfin.yml` so the
   * chosen access posture is checked in and the next deploy never asks again.
   *
   * Persistence only — the caller keeps the value it asked to write and threads
   * it forward, so the file and the wire payload cannot disagree within a run
   * without the config object being mutated behind anyone's back. Unlike
   * {@link persistHostingUrl} this is not best-effort: a deploy must not
   * announce a posture the project does not record, so a failure is reported.
   */
  persistAssetAccess(request: {
    projectRoot: string;
    assetAccess: NonNullable<StaticHostingConfig['assetAccess']>;
  }): Promise<PersistAssetAccessResult>;
}
