import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CliHandledError } from '../../errors.js';
import {
  AppSourceHttpError,
  packageAppSource,
} from '../../utils/app-source.js';
import { type PullDeps, runPull } from '../pull.js';

async function sourceZip(): Promise<Buffer> {
  const project = mkdtempSync(join(tmpdir(), 'rayfin-pull-src-'));
  try {
    mkdirSync(join(project, 'src'));
    writeFileSync(join(project, 'package.json'), '{"name":"app"}');
    writeFileSync(join(project, 'src', 'main.ts'), 'export {}');
    const pkg = await packageAppSource(project);
    if (pkg.status !== 'packaged') throw new Error('fixture not packaged');
    return pkg.zip;
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

function fakeDeps(overrides: Partial<PullDeps> = {}): PullDeps {
  return {
    acquireToken: vi.fn().mockResolvedValue('token'),
    download: vi.fn().mockImplementation(async () => ({
      zip: await sourceZip(),
      sha256: 'abc',
      deploymentId: 'dep-1',
    })),
    hydrate: vi.fn().mockResolvedValue({}),
    install: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

const ids = { workspaceId: 'ws-1', itemId: 'item-1' };

describe('rayfin pull', () => {
  let dir: string;
  let errors: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'rayfin-pull-'));
    errors = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('extracts, binds and installs into an empty directory', async () => {
    const deps = fakeDeps();
    await runPull(dir, { ...ids, output: 'plain' }, deps);

    expect(readFileSync(join(dir, 'src', 'main.ts'), 'utf8')).toBe('export {}');
    expect(deps.hydrate).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: dir, ...ids })
    );
    expect(deps.install).toHaveBeenCalledWith(dir, 'plain');
  });

  it('skips the install with --skip-install', async () => {
    const deps = fakeDeps();
    await runPull(dir, { ...ids, skipInstall: true, output: 'plain' }, deps);
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('refuses a non-empty directory without --force', async () => {
    writeFileSync(join(dir, 'existing.txt'), 'mine');
    const deps = fakeDeps();

    await expect(
      runPull(dir, { ...ids, output: 'plain' }, deps)
    ).rejects.toBeInstanceOf(CliHandledError);

    expect(deps.download).not.toHaveBeenCalled();
    expect(errors.join('\n')).toMatch(/--force/);
  });

  it('overwrites a non-empty directory with --force and keeps other files', async () => {
    writeFileSync(join(dir, 'existing.txt'), 'mine');
    writeFileSync(join(dir, 'package.json'), 'old');
    await runPull(dir, { ...ids, force: true, output: 'plain' }, fakeDeps());

    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(
      '{"name":"app"}'
    );
    expect(existsSync(join(dir, 'existing.txt'))).toBe(true);
  });

  it('requires --workspace-id and --item-id together', async () => {
    await expect(
      runPull(dir, { workspaceId: 'ws-1', output: 'plain' }, fakeDeps())
    ).rejects.toBeInstanceOf(CliHandledError);
  });

  it('pulls the active deployment of a bound project', async () => {
    mkdirSync(join(dir, 'rayfin'));
    writeFileSync(join(dir, 'package.json'), '{}');
    writeFileSync(join(dir, 'rayfin', 'rayfin.yml'), 'id: app\n');
    writeFileSync(
      join(dir, 'rayfin', '.deployments.json'),
      JSON.stringify({
        active: 'my-ws',
        deployments: {
          'my-ws': {
            fabricItemId: 'item-9',
            fabricApiUrl: 'https://baas',
            fabricWorkspaceId: 'ws-9',
            fabricTenantId: 'tenant-9',
          },
        },
      })
    );
    const deps = fakeDeps();

    await runPull(
      join(dir, 'rayfin'),
      { force: true, skipInstall: true, output: 'plain' },
      deps
    );

    expect(deps.download).toHaveBeenCalledWith({
      token: 'token',
      workspaceId: 'ws-9',
      itemId: 'item-9',
    });
    expect(deps.acquireToken).toHaveBeenCalledWith('tenant-9', false);
    expect(existsSync(join(dir, 'src', 'main.ts'))).toBe(true);
  });

  it('explains a missing source (404)', async () => {
    const deps = fakeDeps({
      download: vi
        .fn()
        .mockRejectedValue(new AppSourceHttpError('missing', 404)),
    });
    await expect(
      runPull(dir, { ...ids, output: 'plain' }, deps)
    ).rejects.toBeInstanceOf(CliHandledError);
    expect(errors.join('\n')).toMatch(/No source is stored for this app yet/);
    expect(errors.join('\n')).toMatch(/newer Rayfin CLI/);
  });

  it('explains missing Write access (403)', async () => {
    const deps = fakeDeps({
      download: vi
        .fn()
        .mockRejectedValue(new AppSourceHttpError('forbidden', 403)),
    });
    await expect(
      runPull(dir, { ...ids, output: 'plain' }, deps)
    ).rejects.toBeInstanceOf(CliHandledError);
    expect(errors.join('\n')).toMatch(/You need Write access to this app/);
  });
});
