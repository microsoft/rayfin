/** Fabric item type for a Rayfin app. @internal */
export const APP_BACKEND_ITEM_TYPE = 'AppBackend';

/** Folder suffix Fabric Git integration uses for an AppBackend item. @internal */
export const APP_BACKEND_FOLDER_SUFFIX = `.${APP_BACKEND_ITEM_TYPE}`;

/** `$schema` written into `.platform`. @internal */
export const PLATFORM_SCHEMA_URL =
  'https://developer.microsoft.com/json-schemas/fabric/gitIntegration/platformProperties/2.0.0/schema.json';

/** `$schema` written into `.fabric-app-metadata.json`. @internal */
export const FABRIC_APP_METADATA_SCHEMA_URL =
  'https://developer.microsoft.com/json-schemas/fabric/item/appBackend/fabricAppMetadata/1.0/schema.json';

/**
 * Item-relative paths of every part in an AppBackend definition, matching the
 * layout Fabric Git integration commits for the item. @internal
 */
export const APP_DEFINITION_PATHS = {
  platform: '.platform',
  metadata: '.fabric-app-metadata.json',
  rayfinYml: 'rayfin.yml',
  staticApp: 'frontend/static-app.zip',
  dabConfig: 'data/dab-config.json',
  functionsApp: 'functions/functions-app.zip',
  functionsMetadata: 'functions/deploymetadata.json',
} as const;

/** Item-relative folder holding one `dab-config.json` per GraphQL connector. @internal */
export const CONNECTOR_CONFIGS_DIR = 'connectors';

/** Path of a connector's generated DAB config inside the item folder. @internal */
export function connectorConfigPath(
  connectorName: string
): ConnectorConfigPath {
  return `${CONNECTOR_CONFIGS_DIR}/${connectorName}/dab-config.json`;
}

/** Item-relative path of a connector's generated DAB config. @internal */
export type ConnectorConfigPath = `connectors/${string}/dab-config.json`;

/** One item-relative definition part path. @internal */
export type AppDefinitionPath =
  | (typeof APP_DEFINITION_PATHS)[keyof typeof APP_DEFINITION_PATHS]
  | ConnectorConfigPath;

/** Every fixed definition part path, in the order parts are reported. @internal */
export const ALL_APP_DEFINITION_PATHS: readonly AppDefinitionPath[] =
  Object.values(APP_DEFINITION_PATHS);

/**
 * File name the CLI emits into the static build output for runtime config.
 * It is environment-specific, so it never belongs in a definition. @internal
 */
export const RUNTIME_CONFIG_FILE_NAME = 'rayfin.config.json';
