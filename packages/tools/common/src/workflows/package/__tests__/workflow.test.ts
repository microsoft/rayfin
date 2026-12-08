import { describe, expect, it, vi } from 'vitest';

import {
  createLinkedCancellation,
  noopCancellationToken,
  silentDiagnostics,
} from '../../../adapters/index.js';
import type { RayfinConfig } from '../../../config/index.js';
import type { PackageDeps, PackageProject, PackageRequest } from '../types.js';
import { runPackageWorkflow } from '../workflow.js';

const LOGICAL_ID = 'e2fc122c-41c8-b9ec-4d0b-214bfcd1d41d';
const ITEM = 'promo.AppBackend';
const decoder = new TextDecoder();

function project(
  services: Partial<RayfinConfig['services']> = {}
): PackageProject {
  return {
    projectRoot: '/project',
    config: {
      id: 'promo',
      name: 'promo',
      version: '1.0.0',
      services: {
        auth: { enabled: true },
        data: { enabled: false },
        staticHosting: { enabled: true, folder: 'dist', assetAccess: 'public' },
        functions: { enabled: false },
        ...services,
      },
    } as RayfinConfig,
    environmentOrigins: [],
    secretNames: [],
    undeclaredSecretNames: [],
    packageVersions: { '@microsoft/rayfin-cli': '1.36.2' },
  };
}

function fixture(loaded: PackageProject | null = project()) {
  const files = new Map<string, Uint8Array>();
  const deps: PackageDeps = {
    project: { load: vi.fn().mockResolvedValue(loaded) },
    artifacts: {
      buildStaticApp: vi.fn().mockResolvedValue({
        zip: new Uint8Array([1, 2, 3]),
        readsRuntimeConfig: true,
      }),
      buildDataConfig: vi.fn().mockResolvedValue('{"entities":{}}'),
      buildConnectorConfigs: vi.fn(
        async (_project: PackageProject, names: readonly string[]) =>
          Object.fromEntries(names.map((name) => [name, `{"name":"${name}"}`]))
      ),
      buildFunctions: vi.fn().mockResolvedValue({
        zip: new Uint8Array([9]),
        deployMetadata: '{"runtime":"TypeScript"}',
      }),
    },
    output: {
      read: vi.fn(async (path: string) => files.get(path) ?? null),
      write: vi.fn(async (path: string, content: Uint8Array) => {
        files.set(path, content);
      }),
      remove: vi.fn(async (path: string) => {
        files.delete(path);
      }),
      list: vi.fn(async (dir: string) =>
        [...files.keys()].filter((path) => path.startsWith(`${dir}/`))
      ),
      listFolders: vi.fn(async () => [
        ...new Set([...files.keys()].map((path) => path.split('/')[0]!)),
      ]),
    },
    ids: { newLogicalId: vi.fn().mockReturnValue(LOGICAL_ID) },
    cancellation: noopCancellationToken,
    diagnostics: silentDiagnostics,
    progress: { report: vi.fn() },
  };
  return { deps, files };
}

const connectorTarget = { workspaceId: 'ws', itemId: 'item' };
function connector(name: string, type: string) {
  return {
    name,
    type,
    config: connectorTarget,
    auth: { type: 'delegated' },
    ...(type === 'fabric-semanticmodel' ? { version: '1' } : {}),
  };
}

const write: PackageRequest = { projectPath: '/project', mode: 'write' };

describe('runPackageWorkflow', () => {
  it('writes the Fabric Git layout for the enabled services', async () => {
    const { deps, files } = fixture();

    const result = await runPackageWorkflow(write, deps);

    expect(result.status).toBe('ok');
    expect([...files.keys()].sort()).toEqual([
      `${ITEM}/.fabric-app-metadata.json`,
      `${ITEM}/.platform`,
      `${ITEM}/frontend/static-app.zip`,
      `${ITEM}/rayfin.yml`,
    ]);
    expect(decoder.decode(files.get(`${ITEM}/.platform`))).toContain(
      LOGICAL_ID
    );
    if (result.status === 'ok') {
      expect(result.data.logicalIdSource).toBe('generated');
      expect(result.data.upToDate).toBe(false);
    }
  });

  it('keeps the existing logical id and reports an unchanged re-run as up to date', async () => {
    const { deps, files } = fixture();
    await runPackageWorkflow(write, deps);
    vi.mocked(deps.ids.newLogicalId).mockReturnValue(
      '00000000-0000-0000-0000-000000000000'
    );
    vi.mocked(deps.output.write).mockClear();

    const result = await runPackageWorkflow(write, deps);

    expect(result.status === 'ok' && result.data).toMatchObject({
      logicalId: LOGICAL_ID,
      logicalIdSource: 'existing',
      upToDate: true,
    });
    expect(deps.output.write).not.toHaveBeenCalled();
    expect(files.size).toBe(4);
  });

  it('reports drift in check mode without writing', async () => {
    const { deps, files } = fixture();
    await runPackageWorkflow(write, deps);
    vi.mocked(deps.artifacts.buildStaticApp).mockResolvedValue({
      zip: new Uint8Array([4]),
      readsRuntimeConfig: true,
    });
    vi.mocked(deps.output.write).mockClear();

    const result = await runPackageWorkflow({ ...write, mode: 'check' }, deps);

    expect(result.status === 'ok' && result.data.upToDate).toBe(false);
    expect(
      result.status === 'ok' &&
        result.data.parts.find((p) => p.path === 'frontend/static-app.zip')
          ?.status
    ).toBe('updated');
    expect(deps.output.write).not.toHaveBeenCalled();
    expect(files.get(`${ITEM}/frontend/static-app.zip`)).toEqual(
      new Uint8Array([1, 2, 3])
    );
  });

  it('removes parts for services that are no longer enabled', async () => {
    const { deps, files } = fixture(
      project({
        functions: { enabled: true, auth: { type: 'application' } },
        data: { enabled: true },
      })
    );
    await runPackageWorkflow(write, deps);
    expect(files.has(`${ITEM}/functions/functions-app.zip`)).toBe(true);
    vi.mocked(deps.project.load).mockResolvedValue(project());

    const result = await runPackageWorkflow(write, deps);

    expect(files.has(`${ITEM}/functions/functions-app.zip`)).toBe(false);
    expect(files.has(`${ITEM}/data/dab-config.json`)).toBe(false);
    expect(
      result.status === 'ok' &&
        result.data.parts
          .filter((p) => p.status === 'removed')
          .map((p) => p.path)
    ).toEqual([
      'data/dab-config.json',
      'functions/functions-app.zip',
      'functions/deploymetadata.json',
    ]);
  });

  it('plans without building or writing', async () => {
    const { deps } = fixture();

    const result = await runPackageWorkflow({ ...write, mode: 'plan' }, deps);

    expect(
      result.status === 'ok' && result.data.parts.map((p) => p.status)
    ).toEqual(['planned', 'planned', 'planned', 'planned']);
    expect(deps.artifacts.buildStaticApp).not.toHaveBeenCalled();
    expect(deps.output.write).not.toHaveBeenCalled();
  });

  it('warns when the static app compiles in its backend config', async () => {
    const { deps } = fixture();
    vi.mocked(deps.artifacts.buildStaticApp).mockResolvedValue({
      zip: new Uint8Array([1]),
      readsRuntimeConfig: false,
    });

    const result = await runPackageWorkflow(write, deps);

    expect(result.status).toBe('ok');
    expect(result.warnings?.[0]).toContain('resolveRayfinConfig()');
  });

  it('skips the data part with a warning when there are no entities', async () => {
    const { deps, files } = fixture(project({ data: { enabled: true } }));
    vi.mocked(deps.artifacts.buildDataConfig).mockResolvedValue(null);

    const result = await runPackageWorkflow(write, deps);

    expect(files.has(`${ITEM}/data/dab-config.json`)).toBe(false);
    expect(result.warnings?.[0]).toContain('no entities');
  });

  it('writes a DAB config for each GraphQL connector and none for function-bridge ones', async () => {
    const loaded = project();
    loaded.config.connectors = [
      connector('lake', 'fabric-sqlanalytics'),
      connector('model', 'fabric-semanticmodel'),
    ] as RayfinConfig['connectors'];
    const { deps, files } = fixture(loaded);

    const result = await runPackageWorkflow(write, deps);

    expect(result.status).toBe('ok');
    expect(deps.artifacts.buildConnectorConfigs).toHaveBeenCalledWith(loaded, [
      'lake',
    ]);
    expect(
      decoder.decode(files.get(`${ITEM}/connectors/lake/dab-config.json`))
    ).toBe('{"name":"lake"}');
    expect(files.has(`${ITEM}/connectors/model/dab-config.json`)).toBe(false);
  });

  it('removes the config of a connector that was dropped from rayfin.yml', async () => {
    const loaded = project();
    loaded.config.connectors = [
      connector('lake', 'fabric-sqlanalytics'),
    ] as RayfinConfig['connectors'];
    const { deps, files } = fixture(loaded);
    await runPackageWorkflow(write, deps);
    vi.mocked(deps.project.load).mockResolvedValue(project());

    const result = await runPackageWorkflow(write, deps);

    expect(files.has(`${ITEM}/connectors/lake/dab-config.json`)).toBe(false);
    expect(
      result.status === 'ok' &&
        result.data.parts.find(
          (p) => p.path === 'connectors/lake/dab-config.json'
        )?.status
    ).toBe('removed');
  });

  it('fails instead of writing a definition without a connector schema', async () => {
    const loaded = project();
    loaded.config.connectors = [
      connector('lake', 'fabric-sqlanalytics'),
    ] as RayfinConfig['connectors'];
    const { deps } = fixture(loaded);
    vi.mocked(deps.artifacts.buildConnectorConfigs).mockResolvedValue({});

    const result = await runPackageWorkflow(write, deps);

    expect(result.status === 'failed' && result.error).toMatchObject({
      code: 'connector-build-failed',
      message: expect.stringContaining('lake'),
    });
    expect(deps.output.write).not.toHaveBeenCalled();
  });

  it('plans connector configs without generating them', async () => {
    const loaded = project();
    loaded.config.connectors = [
      connector('lake', 'fabric-sqlanalytics'),
    ] as RayfinConfig['connectors'];
    const { deps } = fixture(loaded);

    const result = await runPackageWorkflow({ ...write, mode: 'plan' }, deps);

    expect(
      result.status === 'ok' && result.data.parts.map((p) => p.path)
    ).toContain('connectors/lake/dab-config.json');
    expect(deps.artifacts.buildConnectorConfigs).not.toHaveBeenCalled();
  });

  it('names the item after the project id, as rayfin up does', async () => {
    const loaded = project();
    loaded.config.name = 'Promo App';
    const { deps, files } = fixture(loaded);

    await runPackageWorkflow(write, deps);

    expect(files.has(`${ITEM}/.platform`)).toBe(true);
    expect(decoder.decode(files.get(`${ITEM}/.platform`))).toContain(
      '"displayName": "promo"'
    );
  });

  it('stops when the output already holds this project under another name', async () => {
    const loaded = project();
    loaded.config.name = 'Promo App';
    const { deps, files } = fixture(loaded);
    files.set(
      'Promo App.AppBackend/.platform',
      new TextEncoder().encode(
        '{"metadata":{"type":"AppBackend","displayName":"Promo App"},"config":{"logicalId":"' +
          LOGICAL_ID +
          '"}}'
      )
    );
    files.set(
      'other.AppBackend/.platform',
      new TextEncoder().encode(
        '{"metadata":{"type":"AppBackend","displayName":"other"}}'
      )
    );

    const result = await runPackageWorkflow(write, deps);
    expect(result.status === 'failed' && result.error).toMatchObject({
      code: 'item-name-mismatch',
      message: expect.stringContaining('Promo App.AppBackend'),
    });
    expect(deps.output.write).not.toHaveBeenCalled();

    const explicit = await runPackageWorkflow(
      { ...write, itemName: 'Promo App' },
      deps
    );
    expect(explicit.status === 'ok' && explicit.data.logicalIdSource).toBe(
      'existing'
    );
  });

  it.each([
    [
      'functions without application auth',
      { functions: { enabled: true } },
      'services.functions.auth',
    ],
    [
      'storage without data',
      { storage: { enabled: true } },
      'Storage requires the Data service',
    ],
  ] as const)(
    'runs the rayfin up config checks: %s',
    async (_label, services, text) => {
      const { deps } = fixture(
        project(services as Partial<RayfinConfig['services']>)
      );

      const result = await runPackageWorkflow({ ...write, mode: 'plan' }, deps);

      expect(result.status === 'failed' && result.error).toMatchObject({
        code: 'invalid-config',
        message: expect.stringContaining(text),
      });
    }
  );

  it('rejects duplicate connector names instead of collapsing them', async () => {
    const loaded = project();
    loaded.config.connectors = [
      connector('lake', 'fabric-sqlanalytics'),
      connector('lake', 'fabric-sqlanalytics'),
    ] as RayfinConfig['connectors'];
    const { deps } = fixture(loaded);

    const result = await runPackageWorkflow(write, deps);

    expect(result.status === 'failed' && result.error).toMatchObject({
      code: 'invalid-config',
      message: expect.stringContaining('Duplicate connector name "lake"'),
    });
  });

  it('treats text parts checked out with CRLF as unchanged', async () => {
    const { deps, files } = fixture();
    await runPackageWorkflow(write, deps);
    for (const path of [`${ITEM}/rayfin.yml`, `${ITEM}/.platform`]) {
      const crlf = decoder.decode(files.get(path)).replace(/\n/g, '\r\n');
      files.set(path, new TextEncoder().encode(crlf));
    }

    const result = await runPackageWorkflow({ ...write, mode: 'check' }, deps);

    expect(result.status === 'ok' && result.data.upToDate).toBe(true);
  });

  it('leaves out and warns about secrets that are only in .env.secrets', async () => {
    const loaded = project();
    loaded.secretNames = ['DECLARED'];
    loaded.undeclaredSecretNames = ['LOCAL_ONLY'];
    const { deps, files } = fixture(loaded);

    const result = await runPackageWorkflow(write, deps);

    const yml = decoder.decode(files.get(`${ITEM}/rayfin.yml`));
    expect(yml).toContain('DECLARED');
    expect(yml).not.toContain('LOCAL_ONLY');
    expect(result.warnings?.join('\n')).toContain('LOCAL_ONLY');
  });

  it.each([
    ['project-not-found', null, write],
    ['invalid-logical-id', project(), { ...write, logicalId: 'nope' }],
    ['invalid-item-name', project(), { ...write, itemName: 'a/b' }],
  ] as const)('fails with %s', async (code, loaded, request) => {
    const { deps } = fixture(loaded);

    const result = await runPackageWorkflow(request, deps);

    expect(result.status === 'failed' && result.error.code).toBe(code);
  });

  it('refuses to overwrite a folder that belongs to another item type', async () => {
    const { deps, files } = fixture();
    files.set(
      `${ITEM}/.platform`,
      new TextEncoder().encode('{"metadata":{"type":"Notebook"}}')
    );

    const result = await runPackageWorkflow(write, deps);

    expect(result.status === 'failed' && result.error.code).toBe(
      'item-folder-conflict'
    );
    expect(deps.output.write).not.toHaveBeenCalled();
  });

  it('maps a build failure to a stable code', async () => {
    const { deps } = fixture();
    vi.mocked(deps.artifacts.buildStaticApp).mockRejectedValue(
      new Error('vite exited 1')
    );

    const result = await runPackageWorkflow(write, deps);

    expect(result.status === 'failed' && result.error).toMatchObject({
      code: 'static-build-failed',
      message: expect.stringContaining('vite exited 1'),
    });
  });

  it('returns cancelled before doing any work', async () => {
    const { deps } = fixture();
    const linked = createLinkedCancellation();
    linked.cancel();

    const result = await runPackageWorkflow(write, {
      ...deps,
      cancellation: linked.token,
    });

    expect(result.status).toBe('cancelled');
    expect(deps.project.load).not.toHaveBeenCalled();
  });
});
