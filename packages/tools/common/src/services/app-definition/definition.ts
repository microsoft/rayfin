import { stringify } from 'yaml';

import type { RayfinConfig } from '../../config/index.js';
import { buildRuntimeSettingsPayload } from '../../external/fabric/runtime-settings-payload.js';

import {
  APP_BACKEND_FOLDER_SUFFIX,
  APP_BACKEND_ITEM_TYPE,
  FABRIC_APP_METADATA_SCHEMA_URL,
  PLATFORM_SCHEMA_URL,
} from './layout.js';

/**
 * Keys that only describe how the local project is built. The workload never
 * reads them, and Fabric does not keep them in the item definition.
 */
const LOCAL_ONLY_SERVICE_KEYS: Readonly<Record<string, readonly string[]>> = {
  data: ['path', 'buildCommand'],
  storage: ['path'],
  staticHosting: ['path', 'root', 'folder', 'buildCommand'],
  functions: ['path', 'buildCommand'],
};

/** Host suffix of the per-item URLs Fabric assigns to static hosting. */
const FABRIC_HOSTING_DOMAIN_SUFFIX = '.fabricapps.net';

const GUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Inputs for {@link buildDefinitionRayfinYml}. @internal */
export interface DefinitionRayfinYmlInput {
  /** Resolved project configuration from `rayfin.yml`. */
  config: Pick<RayfinConfig, 'services' | 'connectors'>;
  /**
   * Hosting URLs of the workspaces this project was deployed to. Their origins
   * are removed from `auth.allowedRedirectUris` because each stage gets its own.
   */
  environmentOrigins?: readonly string[];
  /** Names of the secrets the app declares. Values are never accepted. */
  secretNames?: readonly string[];
}

/** Output of {@link buildDefinitionRayfinYml}. @internal */
export interface DefinitionRayfinYml {
  /** YAML text for the definition's `rayfin.yml` part. */
  content: string;
  /** Redirect URIs removed because they belong to one deployed stage. */
  removedRedirectUris: string[];
  /** Non-fatal notes about values left out of the definition. */
  warnings: string[];
}

/**
 * Build the `rayfin.yml` part of an AppBackend definition.
 *
 * Starts from the same wire payload `rayfin up` posts as runtime settings, so
 * the two cannot drift, then removes everything that must not travel between
 * stages: local build settings, stage-specific hosting origins, and inline
 * credentials. Secrets are listed by name only. @internal
 */
export function buildDefinitionRayfinYml(
  input: DefinitionRayfinYmlInput
): DefinitionRayfinYml {
  const { packageVersions: _packageVersions, ...wire } =
    buildRuntimeSettingsPayload({
      services: input.config.services,
      connectors: input.config.connectors,
      clientVersion: '',
    });
  const { connectors, ...services } = structuredClone(wire) as Record<
    string,
    unknown
  >;
  const warnings: string[] = [];

  for (const [service, keys] of Object.entries(LOCAL_ONLY_SERVICE_KEYS)) {
    const block = services[service];
    if (isRecord(block)) {
      for (const key of keys) delete block[key];
    }
  }

  const auth = isRecord(services.auth) ? services.auth : undefined;
  const smtp =
    auth && isRecord(auth.email) && isRecord(auth.email.smtp)
      ? auth.email.smtp
      : undefined;
  if (smtp && 'password' in smtp) {
    delete smtp.password;
    warnings.push(
      'Left auth.email.smtp.password out of the definition. Set it in each target workspace instead.'
    );
  }

  const removedRedirectUris: string[] = [];
  if (auth && Array.isArray(auth.allowedRedirectUris)) {
    const stageOrigins = new Set(
      (input.environmentOrigins ?? [])
        .map(toOrigin)
        .filter((origin): origin is string => Boolean(origin))
    );
    auth.allowedRedirectUris = auth.allowedRedirectUris.filter((uri) => {
      if (typeof uri !== 'string' || !isStageRedirectUri(uri, stageOrigins)) {
        return true;
      }
      removedRedirectUris.push(uri);
      return false;
    });
  }

  const secretNames = [...new Set(input.secretNames ?? [])]
    .filter((name) => name.length > 0)
    .sort();

  // Fabric keeps connectors beside `services`, as `rayfin.yml` does, even
  // though the runtime-settings wire payload flattens them into one object.
  const document: Record<string, unknown> = { services };
  if (connectors !== undefined) document.connectors = connectors;
  if (secretNames.length > 0) {
    document.secrets = secretNames.map((name) => ({ name }));
  }

  return {
    content: stringify(document, { indentSeq: false }),
    removedRedirectUris,
    warnings,
  };
}

/** Inputs for {@link renderPlatformFile}. @internal */
export interface PlatformFileInput {
  displayName: string;
  logicalId: string;
}

/**
 * Render the `.platform` part Fabric Git integration uses to identify the item.
 * Formatted like Fabric's own export (no trailing newline) to avoid churn. @internal
 */
export function renderPlatformFile(input: PlatformFileInput): string {
  return JSON.stringify(
    {
      $schema: PLATFORM_SCHEMA_URL,
      metadata: {
        type: APP_BACKEND_ITEM_TYPE,
        displayName: input.displayName,
      },
      config: {
        version: '2.0',
        logicalId: input.logicalId,
      },
    },
    null,
    2
  );
}

/** Fields read back from an existing `.platform` part. @internal */
export interface PlatformFileFields {
  type?: string;
  displayName?: string;
  logicalId?: string;
}

/** Parse an existing `.platform`; returns `null` when it is not valid JSON. @internal */
export function parsePlatformFile(content: string): PlatformFileFields | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const metadata = isRecord(parsed.metadata) ? parsed.metadata : {};
  const config = isRecord(parsed.config) ? parsed.config : {};
  return {
    type: typeof metadata.type === 'string' ? metadata.type : undefined,
    displayName:
      typeof metadata.displayName === 'string'
        ? metadata.displayName
        : undefined,
    logicalId:
      typeof config.logicalId === 'string' ? config.logicalId : undefined,
  };
}

/** Render `.fabric-app-metadata.json` with package versions in stable key order. @internal */
export function renderFabricAppMetadata(
  packageVersions: Readonly<Record<string, string>>
): string {
  const sorted = Object.fromEntries(
    Object.entries(packageVersions)
      .filter(([, version]) => typeof version === 'string' && version !== '')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  return JSON.stringify(
    { $schema: FABRIC_APP_METADATA_SCHEMA_URL, packageVersions: sorted },
    null,
    2
  );
}

/** Whether `value` is a GUID, the format Fabric requires for `logicalId`. @internal */
export function isLogicalId(value: string): boolean {
  return GUID_PATTERN.test(value);
}

/**
 * Validate an item display name before it becomes a folder name.
 *
 * Returns a reason when the name cannot be used, or `undefined` when it can. @internal
 */
export function validateItemDisplayName(name: string): string | undefined {
  if (name.trim() === '') return 'The item name is empty.';
  if (name !== name.trim()) {
    return 'The item name starts or ends with whitespace.';
  }
  if (name.length > 256) return 'The item name is longer than 256 characters.';
  if (
    /[\\/:*?"<>|]/.test(name) ||
    [...name].some((char) => char.charCodeAt(0) < 0x20) ||
    name === '.' ||
    name === '..'
  ) {
    return 'The item name contains characters that are not allowed in a folder name.';
  }
  return undefined;
}

/** Folder name Fabric Git integration uses for the item. @internal */
export function itemFolderName(displayName: string): string {
  return `${displayName}${APP_BACKEND_FOLDER_SUFFIX}`;
}

function isStageRedirectUri(uri: string, stageOrigins: Set<string>): boolean {
  const origin = toOrigin(uri);
  if (!origin) return false;
  if (stageOrigins.has(origin)) return true;
  const host = new URL(origin).hostname.toLowerCase();
  return host.endsWith(FABRIC_HOSTING_DOMAIN_SUFFIX);
}

function toOrigin(value: string): string | undefined {
  try {
    const origin = new URL(value).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
