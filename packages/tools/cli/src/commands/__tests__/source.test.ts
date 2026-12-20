import {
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
  type CommandResult,
  type CommandRunner,
  GitClient,
} from '../../utils/git-runner.js';
import type { SourceBinding } from '../../utils/source-api.js';
import {
  readSourceState,
  writeSourceState,
  zipFiles,
} from '../../utils/source-state.js';
import {
  type SourceCommandDeps,
  runSourceConnectGitHub,
  runSourceDisconnect,
} from '../source.js';

vi.mock('../../utils/deployments-registry.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../utils/deployments-registry.js')
  >()),
  getActiveDeployment: () => ({
    workspaceName: 'ws-name',
    record: { workspaceId: 'ws', itemId: 'item', apiUrl: 'https://api/x' },
  }),
}));

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr = ''): CommandResult => ({ code: 1, stdout: '', stderr });

function fakeGit(answers: Array<[string, CommandResult]>) {
  const calls: string[] = [];
  const run: CommandRunner = async (command, args) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    return answers.find(([prefix]) => line.startsWith(prefix))?.[1] ?? ok();
  };
  return { run, calls };
}

describe('rayfin source', () => {
  let root: string;
  let events: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rayfin-source-cmd-'));
    mkdirSync(join(root, 'rayfin'), { recursive: true });
    writeFileSync(join(root, 'rayfin', 'rayfin.yml'), 'id: app\n');
    writeFileSync(join(root, 'package.json'), '{}');
    events = [];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function deps(
    binding: SourceBinding,
    run: CommandRunner,
    overrides: Partial<SourceCommandDeps> = {}
  ): SourceCommandDeps {
    return {
      acquireToken: async () => 'token',
      endpoint: (_token, _ws, itemId) => ({
        itemEndpoint: 'https://api/x',
        authorizationHeader: 'Bearer token',
        itemId,
      }),
      getBinding: async () => binding,
      putBinding: vi.fn(async (_endpoint, update, revision) => {
        events.push(`put ${update.provider} if-match ${revision}`);
        return {
          provider: update.provider,
          revision: revision + 1,
        } as SourceBinding;
      }),
      store: vi.fn(async (_request, options) => {
        events.push(`store if-match ${options.ifMatch}`);
        return {
          outcome: {
            status: 'uploaded' as const,
            fileCount: 2,
            sizeBytes: 1,
            revision: 9,
          },
          zip: Buffer.from('zip'),
        };
      }),
      git: (cwd) =>
        new GitClient(cwd, async (command, args, opts) => {
          events.push([command, ...args].join(' '));
          return run(command, args, opts);
        }),
      loadConfig: () => ({ id: 'app' }) as never,
      writeConfig: vi.fn((updates, _root, options) => {
        events.push(
          options?.removePaths
            ? 'config remove source'
            : `config write ${JSON.stringify(updates)}`
        );
        return { status: 'updated' as const, path: 'rayfin.yml' } as never;
      }),
      ...overrides,
    };
  }

  const onelake = (revision: number): SourceBinding => ({
    provider: 'onelake',
    revision,
  });

  async function syncedAt(revision: number): Promise<void> {
    const files = new Map([
      ['package.json', Buffer.from('{}')],
      ['rayfin/rayfin.yml', Buffer.from('id: app\n')],
    ]);
    await writeSourceState(
      root,
      { itemId: 'item', provider: 'onelake', revision },
      await zipFiles(files)
    );
  }

  describe('connect github', () => {
    const newRepo: Array<[string, CommandResult]> = [
      ['git rev-parse --is-inside-work-tree', fail()],
      ['git diff --cached --quiet', fail()],
      ['git remote get-url', fail()],
    ];

    it('commits, pushes, then binds the app and records rayfin.yml', async () => {
      await syncedAt(3);
      const git = fakeGit(newRepo);
      await runSourceConnectGitHub(
        { repo: 'contoso/sales', yes: true },
        deps(onelake(3), git.run),
        root
      );

      const order = (needle: string) =>
        events.findIndex((e) => e.startsWith(needle));
      expect(order('git init --quiet --initial-branch main')).toBeGreaterThan(
        -1
      );
      expect(
        order('git rm -r --cached --quiet --ignore-unmatch -- rayfin/.source')
      ).toBeGreaterThan(order('git init'));
      expect(order('git add')).toBeGreaterThan(
        order('git rm -r --cached --quiet --ignore-unmatch -- rayfin/.source')
      );
      expect(
        order('git commit --quiet -m Import app from Fabric')
      ).toBeGreaterThan(order('git add'));
      expect(
        order('git remote add origin https://github.com/contoso/sales.git')
      ).toBeGreaterThan(-1);
      expect(order('git push')).toBeGreaterThan(order('git commit'));
      expect(order('put github if-match 3')).toBeGreaterThan(order('git push'));
      expect(order('config remove source')).toBeGreaterThan(
        order('put github')
      );
      expect(events).toContain(
        'config write {"source":{"provider":"github","github":{"repo":"contoso/sales","branch":"main"}}}'
      );
      expect(readFileSync(join(root, '.gitignore'), 'utf8')).toMatch(
        /rayfin\/\.source\//
      );
      expect(await readSourceState(root)).toMatchObject({
        provider: 'github',
        revision: 4,
      });
    });

    it('refuses when this copy is behind the stored source', async () => {
      await syncedAt(2);
      const git = fakeGit(newRepo);
      const d = deps(onelake(3), git.run);
      await expect(
        runSourceConnectGitHub({ repo: 'contoso/sales', yes: true }, d, root)
      ).rejects.toBeInstanceOf(CliHandledError);
      expect(git.calls).toEqual([]);
      expect(d.putBinding).not.toHaveBeenCalled();
    });

    it('requires gh for --create', async () => {
      await syncedAt(3);
      const git = fakeGit([
        ['gh --version', { code: 127, stdout: '', stderr: '' }],
        ...newRepo,
      ]);
      const d = deps(onelake(3), git.run);
      await expect(
        runSourceConnectGitHub(
          { repo: 'contoso/sales', create: true, yes: true },
          d,
          root
        )
      ).rejects.toBeInstanceOf(CliHandledError);
      expect(git.calls.some((c) => c.startsWith('git init'))).toBe(false);
    });

    it('creates a private repository with gh when asked', async () => {
      await syncedAt(3);
      const git = fakeGit(newRepo);
      await runSourceConnectGitHub(
        { repo: 'contoso/sales', create: true, yes: true },
        deps(onelake(3), git.run),
        root
      );
      expect(git.calls).toContain('gh repo create contoso/sales --private');
    });

    it('does not bind the app when the push fails', async () => {
      await syncedAt(3);
      const git = fakeGit([['git push', fail('denied')], ...newRepo]);
      const d = deps(onelake(3), git.run);
      await expect(
        runSourceConnectGitHub({ repo: 'contoso/sales', yes: true }, d, root)
      ).rejects.toBeInstanceOf(CliHandledError);
      expect(d.putBinding).not.toHaveBeenCalled();
    });

    it('rejects an invalid repository name before doing anything', async () => {
      const git = fakeGit([]);
      await expect(
        runSourceConnectGitHub(
          { repo: 'not a repo', yes: true },
          deps(onelake(0), git.run),
          root
        )
      ).rejects.toBeInstanceOf(CliHandledError);
      expect(git.calls).toEqual([]);
    });
  });

  describe('disconnect', () => {
    const github: SourceBinding = {
      provider: 'github',
      revision: 5,
      github: { owner: 'contoso', repo: 'sales', branch: 'main' },
    };
    const cleanCheckout: Array<[string, CommandResult]> = [
      ['git rev-parse --is-inside-work-tree', ok('true')],
      ['git status --porcelain', ok('')],
      ['git rev-list --count', ok('0')],
    ];

    it('switches to OneLake, declares it in the config and stores the code', async () => {
      const git = fakeGit(cleanCheckout);
      await runSourceDisconnect({ yes: true }, deps(github, git.run), root);
      const ours = events.filter((e) => !e.startsWith('git'));
      expect(ours).toEqual([
        'put onelake if-match 5',
        'config remove source',
        'config write {"source":{"provider":"onelake"}}',
        'store if-match "6"',
      ]);
      expect(await readSourceState(root)).toMatchObject({
        provider: 'onelake',
        revision: 9,
      });
    });

    it('refuses with uncommitted or unpushed changes', async () => {
      for (const answers of [
        [['git status --porcelain', ok(' M a.ts')], ...cleanCheckout],
        [['git rev-list --count', ok('2')], ...cleanCheckout],
      ] as Array<Array<[string, CommandResult]>>) {
        const d = deps(github, fakeGit(answers).run);
        await expect(
          runSourceDisconnect({ yes: true }, d, root)
        ).rejects.toBeInstanceOf(CliHandledError);
        expect(d.putBinding).not.toHaveBeenCalled();
      }
    });

    it('records the empty OneLake revision when storing fails, so up can store later', async () => {
      const git = fakeGit(cleanCheckout);
      const d = deps(github, git.run, {
        store: vi.fn(async () => ({
          outcome: { status: 'failed' as const, message: 'boom' },
        })) as never,
      });
      await runSourceDisconnect({ yes: true }, d, root);
      expect(await readSourceState(root)).toMatchObject({
        provider: 'onelake',
        revision: 6,
      });
      const warned = vi
        .mocked(console.warn)
        .mock.calls.concat(vi.mocked(console.log).mock.calls)
        .flat()
        .join('\n');
      expect(warned).toContain(`Run 'rayfin up' in ${root}`);
    });

    it('refuses when the app already uses OneLake', async () => {
      const d = deps(onelake(2), fakeGit(cleanCheckout).run);
      await expect(
        runSourceDisconnect({ yes: true }, d, root)
      ).rejects.toBeInstanceOf(CliHandledError);
    });
  });
});
