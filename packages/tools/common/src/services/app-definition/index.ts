/**
 * AppBackend item-definition product service (Layer 3).
 *
 * Owns the on-disk shape Fabric Git integration uses for a Rayfin app: the
 * folder layout, the `.platform` identity, `.fabric-app-metadata.json`, and the
 * stage-neutral `rayfin.yml`. Binary parts (the static app and functions
 * packages) are produced by the host and only placed here by path.
 */
export {
  ALL_APP_DEFINITION_PATHS,
  APP_BACKEND_FOLDER_SUFFIX,
  APP_BACKEND_ITEM_TYPE,
  APP_DEFINITION_PATHS,
  CONNECTOR_CONFIGS_DIR,
  connectorConfigPath,
  FABRIC_APP_METADATA_SCHEMA_URL,
  PLATFORM_SCHEMA_URL,
  RUNTIME_CONFIG_FILE_NAME,
} from './layout.js';
export type { AppDefinitionPath, ConnectorConfigPath } from './layout.js';
export {
  buildDefinitionRayfinYml,
  isLogicalId,
  itemFolderName,
  parsePlatformFile,
  renderFabricAppMetadata,
  renderPlatformFile,
  validateItemDisplayName,
} from './definition.js';
export type {
  DefinitionRayfinYml,
  DefinitionRayfinYmlInput,
  PlatformFileFields,
  PlatformFileInput,
} from './definition.js';
