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
    },
    ids: { newLogicalId: vi.fn().mockReturnValue(LOGICAL_ID) },
    cancellation: noopCancellationToken,
    diagnostics: silentDiagnostics,
    progress: { report: vi.fn() },
  };
  return { deps, files };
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
      project({ functions: { enabled: true }, data: { enabled: true } })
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
