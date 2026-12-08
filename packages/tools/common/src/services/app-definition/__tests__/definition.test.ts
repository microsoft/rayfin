import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import type { RayfinConfig } from '../../../config/index.js';
import {
  buildDefinitionRayfinYml,
  isLogicalId,
  parsePlatformFile,
  renderFabricAppMetadata,
  renderPlatformFile,
  validateItemDisplayName,
} from '../index.js';

const HOSTING_URL =
  'https://civic-shade-7f3bb507e6-westus3.webapp.fabricapps.net';

function projectConfig(): RayfinConfig {
  return {
    id: 'fabric-apps-promo',
    name: 'fabric-apps-promo',
    version: '1.0.0',
    services: {
      auth: {
        enabled: true,
        fabric: { enabled: true, externalEntraExchange: true },
        password: { enabled: false },
        allowedRedirectUris: [
          'http://localhost:5173',
          'http://127.0.0.1:5173',
          HOSTING_URL,
        ],
      },
      data: {
        enabled: false,
        path: 'packages/data',
        buildCommand: 'npm run build',
      },
      staticHosting: {
        enabled: true,
        path: 'packages/frontend',
        folder: 'dist',
        buildCommand: 'npm run build:fabric',
        indexDocument: 'index.html',
        assetAccess: 'public',
        embedded: { only: false },
      },
      storage: { enabled: false },
      functions: { enabled: false },
    },
  } as RayfinConfig;
}

describe('buildDefinitionRayfinYml', () => {
  it('produces the stage-neutral services block Fabric Git integration stores', () => {
    const result = buildDefinitionRayfinYml({
      config: projectConfig(),
      environmentOrigins: [`${HOSTING_URL}/`],
    });

    expect(parse(result.content)).toEqual({
      services: {
        auth: {
          enabled: true,
          fabric: { enabled: true, externalEntraExchange: true },
          password: { enabled: false },
          allowedRedirectUris: [
            'http://localhost:5173',
            'http://127.0.0.1:5173',
          ],
        },
        data: { enabled: false },
        staticHosting: {
          enabled: true,
          indexDocument: 'index.html',
          anonymousAccess: true,
          embedded: { only: false },
        },
        storage: { enabled: false },
        functions: { enabled: false },
      },
    });
    expect(result.removedRedirectUris).toEqual([HOSTING_URL]);
    expect(result.content).not.toContain('packageVersions');
  });

  it('removes Fabric-assigned hosting origins even without a recorded deployment', () => {
    const config = projectConfig();
    config.services.auth.allowedRedirectUris = [
      'https://app.contoso.com',
      'https://other-1234-eastus.webapp.fabricapps.net/callback',
    ];

    const result = buildDefinitionRayfinYml({ config });

    expect(parse(result.content).services.auth.allowedRedirectUris).toEqual([
      'https://app.contoso.com',
    ]);
  });

  it('lists secrets by sorted, unique name and never carries smtp passwords', () => {
    const config = projectConfig();
    config.services.auth.email = {
      enabled: true,
      provider: 'smtp',
      senderName: 'App',
      verificationTokenExpirationHours: 24,
      passwordResetTokenExpirationMinutes: 30,
      smtp: {
        host: 'smtp.contoso.com',
        port: 587,
        senderEmail: 'a@contoso.com',
        password: 'hunter2',
      },
    };

    const result = buildDefinitionRayfinYml({
      config,
      secretNames: ['SQL_SERVER', 'BOOTSTRAP_HEAD_EMAIL', 'SQL_SERVER'],
    });

    const parsed = parse(result.content);
    expect(parsed.secrets).toEqual([
      { name: 'BOOTSTRAP_HEAD_EMAIL' },
      { name: 'SQL_SERVER' },
    ]);
    expect(parsed.services.auth.email.smtp).not.toHaveProperty('password');
    expect(result.content).not.toContain('hunter2');
    expect(result.warnings).toHaveLength(1);
  });

  it('writes connectors in the workload map shape beside services', () => {
    const config = projectConfig();
    config.connectors = [
      {
        name: 'sales',
        type: 'fabric-sqldatabase',
        auth: { type: 'delegated' },
      },
    ] as RayfinConfig['connectors'];

    const parsed = parse(buildDefinitionRayfinYml({ config }).content);

    expect(parsed.connectors).toEqual({
      sales: { connector: 'fabric-sqldatabase', auth: { type: 'delegated' } },
    });
    expect(parsed.services).not.toHaveProperty('connectors');
  });
});

describe('platform file', () => {
  it('round-trips the logical id and display name', () => {
    const text = renderPlatformFile({
      displayName: 'fabric-apps-promo',
      logicalId: 'e2fc122c-41c8-b9ec-4d0b-214bfcd1d41d',
    });

    expect(parsePlatformFile(text)).toEqual({
      type: 'AppBackend',
      displayName: 'fabric-apps-promo',
      logicalId: 'e2fc122c-41c8-b9ec-4d0b-214bfcd1d41d',
    });
  });

  it('returns null for content that is not JSON', () => {
    expect(parsePlatformFile('not json')).toBeNull();
  });
});

describe('renderFabricAppMetadata', () => {
  it('writes versions in stable key order', () => {
    const text = renderFabricAppMetadata({
      '@microsoft/rayfin-cli': '1.36.2',
      '@microsoft/rayfin-auth': '1.36.2',
    });

    expect(Object.keys(JSON.parse(text).packageVersions)).toEqual([
      '@microsoft/rayfin-auth',
      '@microsoft/rayfin-cli',
    ]);
  });
});

describe('validation helpers', () => {
  it('accepts GUID logical ids only', () => {
    expect(isLogicalId('0395c9d3-6636-a778-4b3b-822568501d5b')).toBe(true);
    expect(isLogicalId('not-a-guid')).toBe(false);
  });

  it('rejects item names that cannot be folder names', () => {
    expect(validateItemDisplayName('sales-leads')).toBeUndefined();
    expect(validateItemDisplayName('../escape')).toBeDefined();
    expect(validateItemDisplayName(' padded')).toBeDefined();
    expect(validateItemDisplayName('')).toBeDefined();
  });
});
