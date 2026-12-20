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
  AppSourceManagedByGitHubError,
  packageAppSource,
} from '../../utils/app-source.js';
import { type CommandRunner, GitClient } from '../../utils/git-runner.js';
import type { SourceBinding } from '../../utils/source-api.js';
import {
  readSourceState,
  writeSourceState,
  zipFiles,
} from '../../utils/source-state.js';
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
    getBinding: vi.fn().mockResolvedValue(null),
    git: vi.fn(() => {
      throw new Error('git not expected');
    }),
    hydrate: vi.fn().mockResolvedValue({}),
    install: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

function files(entries: Record<string, string>): Map<string, Buffer> {
  return new Map(
    Object.entries(entries).map(([path, text]) => [path, Buffer.from(text)])
  );
}

function writeTree(root: string, entries: Record<string, string>): void {
  for (const [path, text] of Object.entries(entries)) {
    const full = join(root, ...path.split('/'));
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, text);
  }
}

function binding(revision: number, extra: Partial<SourceBinding> = {}) {
  return { provider: 'onelake' as const, revision, github: null, ...extra };
}

const BASE = {
  'rayfin/rayfin.yml': 'id: app\n',
  'package.json': '{"name":"app"}',
  'src/main.ts': 'line1\nline2\nline3\n',
  'src/old.ts': 'old\n',
};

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

  it('removes the folder it created when the stored archive is refused', async () => {
    const target = join(dir, 'new-app');
    const zip = await zipFiles(files({ 'a.txt': 'a', '.git/config': 'x' }));
    await expect(
      runPull(
        target,
        { ...ids, output: 'plain' },
        fakeDeps({
          download: vi
            .fn()
            .mockResolvedValue({ zip, sha256: 'abc', deploymentId: 'd' }),
        })
      )
    ).rejects.toBeInstanceOf(CliHandledError);
    expect(errors.join('\n')).toMatch(/protected path/);
    expect(existsSync(target)).toBe(false);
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

  it('records the pulled revision and merge base in a new directory', async () => {
    const deps = fakeDeps({
      download: vi.fn().mockImplementation(async () => ({
        zip: await sourceZip(),
        revision: 4,
        sha256: 'abc',
      })),
    });
    await runPull(dir, { ...ids, skipInstall: true, output: 'plain' }, deps);

    expect(await readSourceState(dir)).toMatchObject({
      itemId: 'item-1',
      provider: 'onelake',
      revision: 4,
    });
    expect(existsSync(join(dir, 'rayfin', '.source', 'base.zip'))).toBe(true);
  });

  describe('existing project', () => {
    async function seedProject(local: Record<string, string>): Promise<void> {
      writeTree(dir, local);
      await writeSourceState(
        dir,
        { itemId: 'item-1', provider: 'onelake', revision: 1 },
        await zipFiles(files(BASE))
      );
    }

    function remoteDeps(remote: Record<string, string>, revision = 2) {
      return fakeDeps({
        getBinding: vi.fn().mockResolvedValue(binding(revision)),
        download: vi.fn().mockImplementation(async () => ({
          zip: await zipFiles(files(remote)),
          revision,
        })),
      });
    }

    it('fast-forwards a clean project and deletes files removed remotely', async () => {
      await seedProject(BASE);
      const remote = { ...BASE, 'src/main.ts': 'line1\nLINE2\nline3\n' };
      delete (remote as Record<string, string>)['src/old.ts'];

      await runPull(dir, { ...ids, output: 'plain' }, remoteDeps(remote));

      expect(readFileSync(join(dir, 'src', 'main.ts'), 'utf8')).toBe(
        'line1\nLINE2\nline3\n'
      );
      expect(existsSync(join(dir, 'src', 'old.ts'))).toBe(false);
      expect((await readSourceState(dir))?.revision).toBe(2);
      // package.json did not change, so nothing is reinstalled.
      expect(existsSync(join(dir, 'rayfin', '.source', 'backups'))).toBe(true);
    });

    it('merges non-overlapping edits and writes markers for overlapping ones', async () => {
      await seedProject({
        ...BASE,
        'src/main.ts': 'LOCAL1\nline2\nline3\n',
        'src/old.ts': 'mine\n',
      });
      const remote = {
        ...BASE,
        'src/main.ts': 'line1\nline2\nREMOTE3\n',
        'src/old.ts': 'theirs\n',
      };

      await runPull(dir, { ...ids, output: 'plain' }, remoteDeps(remote));

      expect(readFileSync(join(dir, 'src', 'main.ts'), 'utf8')).toBe(
        'LOCAL1\nline2\nREMOTE3\n'
      );
      const conflicted = readFileSync(join(dir, 'src', 'old.ts'), 'utf8');
      expect(conflicted).toContain(
        '<<<<<<< local\nmine\n=======\ntheirs\n>>>>>>> remote'
      );
      expect(errors.join('\n')).not.toMatch(/❌/);
      expect((await readSourceState(dir))?.revision).toBe(2);
    });

    it('does nothing when already at the stored revision', async () => {
      await seedProject(BASE);
      const deps = remoteDeps(BASE, 1);
      await runPull(dir, { ...ids, output: 'plain' }, deps);
      expect(deps.download).not.toHaveBeenCalled();
      expect(deps.hydrate).not.toHaveBeenCalled();
    });

    it('treats a project without sync state as diverged (empty base)', async () => {
      writeTree(dir, { ...BASE, 'src/main.ts': 'mine\n' });
      await runPull(
        dir,
        { ...ids, output: 'plain' },
        remoteDeps({ ...BASE, 'src/main.ts': 'theirs\n' })
      );
      expect(readFileSync(join(dir, 'src', 'main.ts'), 'utf8')).toContain(
        '<<<<<<< local'
      );
    });

    it('records an empty OneLake record without downloading', async () => {
      await seedProject(BASE);
      const deps = fakeDeps({
        getBinding: vi
          .fn()
          .mockResolvedValue(binding(3, { sourceAvailable: false })),
      });
      await runPull(dir, { ...ids, output: 'plain' }, deps);
      expect(deps.download).not.toHaveBeenCalled();
      expect(deps.hydrate).not.toHaveBeenCalled();
      expect((await readSourceState(dir))?.revision).toBe(3);
      expect(readFileSync(join(dir, 'src', 'main.ts'), 'utf8')).toBe(
        BASE['src/main.ts']
      );
    });

    it('records the revision when OneLake has no snapshot to download (404)', async () => {
      await seedProject(BASE);
      const deps = fakeDeps({
        getBinding: vi.fn().mockResolvedValue(binding(3)),
        download: vi
          .fn()
          .mockRejectedValue(new AppSourceHttpError('missing', 404)),
      });
      await runPull(dir, { ...ids, output: 'plain' }, deps);
      expect((await readSourceState(dir))?.revision).toBe(3);
      expect(existsSync(join(dir, 'rayfin', '.source', 'base.zip'))).toBe(
        false
      );
      expect(errors.join('\n')).not.toMatch(/❌/);
    });

    it('never writes remote entries that are always excluded', async () => {
      await seedProject(BASE);
      const warn = vi.mocked(console.warn);
      await runPull(
        dir,
        { ...ids, output: 'plain' },
        remoteDeps({ ...BASE, '.env': 'SECRET=1', '.npmrc': 'token' })
      );
      expect(existsSync(join(dir, '.env'))).toBe(false);
      expect(existsSync(join(dir, '.npmrc'))).toBe(false);
      expect(
        warn.mock.calls
          .concat(vi.mocked(console.log).mock.calls)
          .flat()
          .join('\n')
      ).toMatch(/\.env/);
    });
  });

  describe('GitHub mode', () => {
    function gitDeps(run: CommandRunner, extra: Partial<PullDeps> = {}) {
      return fakeDeps({
        getBinding: vi.fn().mockResolvedValue(
          binding(3, {
            provider: 'github',
            github: { owner: 'o', repo: 'r', branch: 'dev', path: 'apps/x' },
          })
        ),
        git: vi.fn((cwd: string) => new GitClient(cwd, run)),
        ...extra,
      });
    }

    it('clones the repository and binds the project at its path', async () => {
      const calls: string[][] = [];
      const run: CommandRunner = async (_cmd, args) => {
        calls.push([...args]);
        return { code: 0, stdout: 'git version 2', stderr: '' };
      };
      const target = join(dir, 'clone');
      const deps = gitDeps(run);
      await runPull(
        target,
        { ...ids, skipInstall: true, output: 'plain' },
        deps
      );

      expect(calls).toContainEqual([
        'clone',
        '--quiet',
        '--branch',
        'dev',
        'https://github.com/o/r.git',
        target,
      ]);
      expect(deps.download).not.toHaveBeenCalled();
      expect(deps.hydrate).toHaveBeenCalledWith(
        expect.objectContaining({ projectRoot: join(target, 'apps', 'x') })
      );
    });

    it('explains missing repository access', async () => {
      const run: CommandRunner = async (_cmd, args) =>
        args[0] === 'clone'
          ? {
              code: 128,
              stdout: '',
              stderr: 'remote: Repository not found.',
            }
          : { code: 0, stdout: '', stderr: '' };
      await expect(
        runPull(join(dir, 'clone'), { ...ids, output: 'plain' }, gitDeps(run))
      ).rejects.toBeInstanceOf(CliHandledError);
      expect(errors.join('\n')).toMatch(
        /lives in github\.com\/o\/r, and you don't have access/
      );
      expect(errors.join('\n')).toMatch(/Ask the app owner for access/);
    });

    it('falls back to the download 409 when the binding is unavailable', async () => {
      const calls: string[][] = [];
      const run: CommandRunner = async (_cmd, args) => {
        calls.push([...args]);
        return { code: 0, stdout: '', stderr: '' };
      };
      const deps = gitDeps(run, {
        getBinding: vi.fn().mockRejectedValue(new Error('offline')),
        download: vi
          .fn()
          .mockRejectedValue(
            new AppSourceManagedByGitHubError({ repo: 'o/r', branch: 'main' })
          ),
      });
      await runPull(
        join(dir, 'clone'),
        { ...ids, skipInstall: true, output: 'plain' },
        deps
      );
      expect(calls.find((args) => args[0] === 'clone')).toContain('main');
    });
  });
});
