/**
 * Client for the source binding routes (`__private/source/binding`,
 * `__private/source/commit`): where an item's code lives and which revision
 * of it is current.
 */
import type { Diagnostics } from '@microsoft/rayfin-tools-common/_internal/adapters';

import { MONIKER_HEADER } from '../config/constants.js';

import {
  readConflictDetails,
  withQueryParam,
  type SourceConflictDetails,
} from './app-source.js';
import { fabricFetch, throwIfNotOk } from './http-client.js';

/** Coordinates the item endpoint is reached with. */
export interface SourceEndpoint {
  itemEndpoint: string;
  authorizationHeader: string;
  itemId: string;
}

export interface SourceBindingGitHub {
  owner: string;
  repo: string;
  branch: string;
  path?: string;
  deployedCommit?: string;
  dirty?: boolean;
}

/** Server view of where an item's source lives. */
export interface SourceBinding {
  provider: 'onelake' | 'github';
  /** Monotonic revision; `0` means nothing has been stored yet. */
  revision: number;
  updatedBy?: string;
  updatedAt?: string;
  github?: SourceBindingGitHub | null;
  /**
   * Whether a OneLake snapshot is stored. `false` for a OneLake record with
   * no zip (e.g. after moving back from GitHub); absent when unknown.
   */
  sourceAvailable?: boolean;
}

/** Thrown when a binding write loses a revision race (`412`). */
export class SourceRevisionConflictError extends Error {
  constructor(public readonly details: SourceConflictDetails) {
    super(
      'Someone changed where this app stores its source while you were working. ' +
        "Run 'rayfin source status' and try again."
    );
    this.name = 'SourceRevisionConflictError';
  }
}

function baseUrl(endpoint: SourceEndpoint): string {
  return `${endpoint.itemEndpoint.replace(/\/+$/, '')}/__private/source`;
}

function headers(
  endpoint: SourceEndpoint,
  extra: Record<string, string> = {}
): Record<string, string> {
  return {
    Authorization: endpoint.authorizationHeader,
    [MONIKER_HEADER]: endpoint.itemId,
    Accept: 'application/json',
    ...extra,
  };
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Normalize a binding response body; unknown shapes degrade to OneLake. */
export function parseSourceBinding(raw: unknown): SourceBinding {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<
    string,
    unknown
  >;
  const revision =
    typeof body.revision === 'number' && Number.isInteger(body.revision)
      ? body.revision
      : 0;
  const provider = body.provider === 'github' ? 'github' : 'onelake';
  // The service serializes the mirror as `gitHub`; the contract spells it
  // `github`. Accept any casing.
  const ghKey = Object.keys(body).find((k) => k.toLowerCase() === 'github');
  const ghRaw = ghKey ? body[ghKey] : undefined;
  let github: SourceBindingGitHub | null = null;
  if (ghRaw && typeof ghRaw === 'object') {
    const gh = ghRaw as Record<string, unknown>;
    const owner = str(gh.owner);
    const repo = str(gh.repo);
    if (owner && repo) {
      github = {
        owner,
        repo,
        branch: str(gh.branch) ?? 'main',
        ...(str(gh.path) ? { path: str(gh.path) } : {}),
        ...(str(gh.deployedCommit)
          ? { deployedCommit: str(gh.deployedCommit) }
          : {}),
        ...(typeof gh.dirty === 'boolean' ? { dirty: gh.dirty } : {}),
      };
    }
  }
  return {
    provider,
    revision,
    ...(str(body.updatedBy) ? { updatedBy: str(body.updatedBy) } : {}),
    ...(str(body.updatedAt) ? { updatedAt: str(body.updatedAt) } : {}),
    github,
    ...(typeof body.sourceAvailable === 'boolean'
      ? { sourceAvailable: body.sourceAvailable }
      : {}),
  };
}

async function readBinding(
  resp: Response,
  context: string
): Promise<SourceBinding> {
  const text = await throwIfNotOk(resp, context);
  try {
    return parseSourceBinding(JSON.parse(text));
  } catch {
    return parseSourceBinding(undefined);
  }
}

/**
 * Read the item's source binding. When the binding omits `sourceAvailable`
 * for a OneLake record with a revision, it is filled in from the deploy
 * status route (best effort).
 *
 * @returns `null` when the service does not support source bindings (`404`).
 */
export async function getSourceBinding(
  endpoint: SourceEndpoint,
  options: { diagnostics?: Diagnostics } = {}
): Promise<SourceBinding | null> {
  const resp = await fabricFetch(
    `${baseUrl(endpoint)}/binding`,
    { method: 'GET', headers: headers(endpoint) },
    options.diagnostics
  );
  if (resp.status === 404) {
    await resp.text().catch(() => undefined);
    return null;
  }
  const binding = await readBinding(resp, 'Reading the source binding failed');
  if (
    binding.provider === 'onelake' &&
    binding.revision > 0 &&
    binding.sourceAvailable === undefined
  ) {
    const available = await getStatusSourceAvailable(endpoint, options);
    if (available !== undefined) binding.sourceAvailable = available;
  }
  return binding;
}

/**
 * `sourceAvailable` from `GET __private/webapp/deploy/status`, or
 * `undefined` when the status cannot be read.
 */
export async function getStatusSourceAvailable(
  endpoint: SourceEndpoint,
  options: { diagnostics?: Diagnostics } = {}
): Promise<boolean | undefined> {
  try {
    const resp = await fabricFetch(
      `${endpoint.itemEndpoint.replace(/\/+$/, '')}/__private/webapp/deploy/status`,
      { method: 'GET', headers: headers(endpoint) },
      options.diagnostics
    );
    const text = await resp.text();
    if (!resp.ok) return undefined;
    const body = JSON.parse(text) as { sourceAvailable?: unknown };
    return typeof body.sourceAvailable === 'boolean'
      ? body.sourceAvailable
      : undefined;
  } catch {
    return undefined;
  }
}

/** Body of a binding write. */
export interface SourceBindingUpdate {
  provider: 'onelake' | 'github';
  github?: { owner: string; repo: string; branch: string; path?: string };
}

/**
 * Change where the item's source lives. `expectedRevision` is sent as
 * `If-Match`. Uses POST because the `appbackends` `__private` passthrough
 * only forwards GET/POST (a PUT gets a gateway 404).
 *
 * @throws {@link SourceRevisionConflictError} on a revision mismatch.
 */
export async function putSourceBinding(
  endpoint: SourceEndpoint,
  update: SourceBindingUpdate,
  expectedRevision: number,
  options: { diagnostics?: Diagnostics } = {}
): Promise<SourceBinding> {
  const resp = await fabricFetch(
    withQueryParam(
      `${baseUrl(endpoint)}/binding`,
      'ifMatch',
      String(expectedRevision)
    ),
    {
      method: 'POST',
      headers: headers(endpoint, {
        'Content-Type': 'application/json',
        'If-Match': `"${expectedRevision}"`,
      }),
      body: JSON.stringify(update),
    },
    options.diagnostics
  );
  if (resp.status === 412) {
    const text = await resp.text().catch(() => '');
    throw new SourceRevisionConflictError(
      readConflictDetails(resp.headers, text)
    );
  }
  return readBinding(resp, 'Updating the source binding failed');
}

/** Record the commit a GitHub-mode deploy shipped. */
export async function postSourceCommit(
  endpoint: SourceEndpoint,
  body: { commit: string; dirty: boolean; deploymentId?: string },
  options: { diagnostics?: Diagnostics } = {}
): Promise<SourceBinding> {
  const resp = await fabricFetch(
    `${baseUrl(endpoint)}/commit`,
    {
      method: 'POST',
      headers: headers(endpoint, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    },
    options.diagnostics
  );
  return readBinding(resp, 'Recording the deployed commit failed');
}
