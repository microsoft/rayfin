import type { RayfinConfig } from '@microsoft/rayfin-tools-common/_internal/config';
import { describe, expect, it, vi } from 'vitest';

import {
  type CommandResult,
  type CommandRunner,
  GitClient,
} from '../git-runner.js';
import type { SourceBinding } from '../source-api.js';
import {
  BASE_SOURCE_REVISION_HEADER,
  type SourceSyncDeps,
  finalizeSource,
  preflightSource,
} from '../source-sync.js';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });

/** Fake git: answers by the first matching args prefix; records calls. */
function fakeGit(answers: Array<[string, CommandResult]>) {
  const calls: string[] = [];
  const run: CommandRunner = async (command, args) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    const match = answers.find(([prefix]) => line.startsWith(prefix));
    return match ? match[1] : ok();
  };
  return { run, calls };
}

const HEAD = 'a'.repeat(40);
const DEPLOYED = 'b'.repeat(40);

const cleanRepo: Array<[string, CommandResult]> = [
  ['git rev-parse --is-inside-work-tree', ok('true')],
  ['git rev-parse --verify --quiet HEAD', ok(HEAD)],
  ['git status --porcelain', ok('')],
  ['git rev-list --count', ok('0')],
];

function deps(
  binding: SourceBinding | null | Error,
  overrides: Partial<SourceSyncDeps> = {},
  run: CommandRunner = fakeGit(cleanRepo).run
): SourceSyncDeps {
  return {
    getBinding: vi.fn(async () => {
      if (binding instanceof Error) throw binding;
      return binding;
    }),
    putBinding: vi.fn(
      async () => ({ provider: 'github', revision: 9 }) as SourceBinding
    ),
    postCommit: vi.fn(
      async () => ({ provider: 'github', revision: 10 }) as SourceBinding
    ),
    store: vi.fn(async () => ({
      outcome: {
        status: 'uploaded' as const,
        fileCount: 1,
        sizeBytes: 10,
        revision: 6,
      },
      zip: Buffer.from('zip'),
    })),
    readState: vi.fn(async () => ({
      itemId: 'item',
      provider: 'onelake' as const,
      revision: 5,
      syncedAt: '',
    })),
    writeState: vi.fn(async () => undefined),
    git: (cwd) => new GitClient(cwd, run),
    findConflicts: vi.fn(async () => []),
    ...overrides,
  };
}

const onelakeConfig = { id: 'app', services: {} } as unknown as RayfinConfig;
const githubConfig = (requireClean = false) =>
  ({
    id: 'app',
    services: {},
    source: { provider: 'github', github: { repo: 'o/r', requireClean } },
  }) as unknown as RayfinConfig;

const request = (config: RayfinConfig, force = false) => ({
  projectRoot: '/proj',
  config,
  itemEndpoint: 'https://api/x',
  authorizationHeader: 'Bearer t',
  itemId: 'item',
  workspaceId: 'ws',
  force,
});

const onelakeBinding = (revision: number): SourceBinding => ({
  provider: 'onelake',
  revision,
  updatedBy: 'ana@contoso.com',
  github: null,
});

const githubBinding = (
  extra: Partial<NonNullable<SourceBinding['github']>> = {}
): SourceBinding => ({
  provider: 'github',
  revision: 8,
  github: {
    owner: 'o',
    repo: 'r',
    branch: 'main',
    deployedCommit: DEPLOYED,
    ...extra,
  },
});

describe('preflightSource (OneLake)', () => {
  it('blocks while files still hold pull conflict markers, unless forced', async () => {
    const findConflicts = vi.fn(async () => ['README.md']);
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(5), { findConflicts })
    );
    expect(result).toMatchObject({
      status: 'blocked',
      code: 'source-conflicts',
    });
    expect((result as { message: string }).message).toContain('README.md');

    const forced = await preflightSource(
      request(onelakeConfig, true),
      deps(onelakeBinding(5), { findConflicts })
    );
    expect(forced).toMatchObject({ status: 'proceed' });
  });

  it('proceeds with If-Match and the base header when at the stored revision', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(5))
    );
    expect(result).toEqual({
      status: 'proceed',
      plan: { provider: 'onelake', ifMatch: '"5"', baseRevision: 5 },
      deployHeaders: { [BASE_SOURCE_REVISION_HEADER]: '5' },
    });
  });

  it('treats a first upload as revision 0', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(0), { readState: vi.fn(async () => undefined) })
    );
    expect(result).toMatchObject({
      status: 'proceed',
      plan: { ifMatch: '"0"' },
    });
  });

  it('proceeds at the revision of an empty OneLake record (back from GitHub)', async () => {
    for (const readState of [
      vi.fn(async () => undefined),
      vi.fn(async () => ({
        itemId: 'item',
        provider: 'github' as const,
        revision: 2,
        syncedAt: '',
      })),
    ]) {
      const result = await preflightSource(
        request(onelakeConfig),
        deps({ ...onelakeBinding(7), sourceAvailable: false }, { readState })
      );
      expect(result).toEqual({
        status: 'proceed',
        plan: { provider: 'onelake', ifMatch: '"7"', baseRevision: 7 },
        deployHeaders: { [BASE_SOURCE_REVISION_HEADER]: '7' },
      });
    }
  });

  it('blocks when someone stored newer source, naming who', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(6))
    );
    expect(result).toMatchObject({ status: 'blocked', code: 'source-behind' });
    if (result.status === 'blocked') {
      expect(result.message).toMatch(/ana@contoso\.com/);
      expect(result.message).toMatch(/rayfin pull/);
    }
  });

  it('points a never-synced copy at a fresh pull of the stored code', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(6), { readState: vi.fn(async () => undefined) })
    );
    expect(result).toMatchObject({ status: 'blocked', code: 'source-behind' });
    if (result.status === 'blocked') {
      expect(result.message).toMatch(/never been synced/);
      expect(result.message).toContain(
        'rayfin pull <new-folder> --workspace-id ws --item-id item'
      );
    }
  });

  it('ignores sync state recorded for another item', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(onelakeBinding(5), {
        readState: vi.fn(async () => ({
          itemId: 'other',
          provider: 'onelake' as const,
          revision: 5,
          syncedAt: '',
        })),
      })
    );
    expect(result.status).toBe('blocked');
  });

  it('overwrites with If-Match * under --force', async () => {
    const result = await preflightSource(
      request(onelakeConfig, true),
      deps(onelakeBinding(6))
    );
    expect(result).toEqual({
      status: 'proceed',
      plan: { provider: 'onelake', ifMatch: '*' },
    });
  });

  it('falls back to an unchecked upload when the service has no bindings', async () => {
    const result = await preflightSource(request(onelakeConfig), deps(null));
    expect(result).toEqual({
      status: 'proceed',
      plan: { provider: 'unchecked' },
    });
  });

  it('fails closed when the binding cannot be read, unless forced', async () => {
    expect(
      await preflightSource(request(onelakeConfig), deps(new Error('boom')))
    ).toMatchObject({ status: 'blocked', code: 'source-check-failed' });
    expect(
      await preflightSource(
        request(onelakeConfig, true),
        deps(new Error('boom'))
      )
    ).toMatchObject({ status: 'proceed', plan: { ifMatch: '*' } });
  });

  it('blocks a stale OneLake copy of a GitHub app', async () => {
    const result = await preflightSource(
      request(onelakeConfig),
      deps(githubBinding())
    );
    expect(result).toMatchObject({
      status: 'blocked',
      code: 'source-provider-mismatch',
    });
  });
});

describe('preflightSource (GitHub)', () => {
  it('proceeds when HEAD contains the deployed commit', async () => {
    const git = fakeGit([...cleanRepo, ['git merge-base --is-ancestor', ok()]]);
    const result = await preflightSource(
      request(githubConfig()),
      deps(githubBinding(), {}, git.run)
    );
    expect(result).toEqual({
      status: 'proceed',
      plan: { provider: 'github', commit: HEAD, dirty: false, revision: 8 },
    });
    expect(git.calls).toContain('git fetch --quiet origin main');
  });

  it('blocks when the deployed commit is not an ancestor of HEAD', async () => {
    const git = fakeGit([
      ...cleanRepo,
      ['git merge-base --is-ancestor', { code: 1, stdout: '', stderr: '' }],
    ]);
    const result = await preflightSource(
      request(githubConfig()),
      deps(githubBinding(), {}, git.run)
    );
    expect(result).toMatchObject({ status: 'blocked', code: 'source-behind' });
    if (result.status === 'blocked') expect(result.message).toMatch(/git pull/);
  });

  it('blocks when the deployed commit is unknown locally, unless forced', async () => {
    const git = fakeGit([
      ...cleanRepo,
      ['git cat-file', { code: 1, stdout: '', stderr: '' }],
    ]);
    expect(
      await preflightSource(
        request(githubConfig()),
        deps(githubBinding(), {}, git.run)
      )
    ).toMatchObject({ status: 'blocked', code: 'source-behind' });
    expect(
      await preflightSource(
        request(githubConfig(), true),
        deps(githubBinding(), {}, git.run)
      )
    ).toMatchObject({ status: 'proceed' });
  });

  const dirtyRepo: Array<[string, CommandResult]> = [
    ['git status --porcelain', ok(' M src/a.ts')],
    ...cleanRepo,
  ];

  it('warns about uncommitted changes and records the deploy as dirty', async () => {
    const git = fakeGit(dirtyRepo);
    const result = await preflightSource(
      request(githubConfig()),
      deps(githubBinding({ deployedCommit: undefined }), {}, git.run)
    );
    expect(result).toMatchObject({
      status: 'proceed',
      plan: { provider: 'github', dirty: true },
    });
    if (result.status === 'proceed') {
      expect(result.warnings?.join('\n')).toMatch(/uncommitted changes/);
    }
  });

  it('blocks uncommitted changes when requireClean is set', async () => {
    const git = fakeGit(dirtyRepo);
    const result = await preflightSource(
      request(githubConfig(true)),
      deps(githubBinding({ deployedCommit: undefined }), {}, git.run)
    );
    expect(result).toMatchObject({
      status: 'blocked',
      code: 'source-not-clean',
    });
  });

  it('syncs the binding when the branch in rayfin.yml changed', async () => {
    const git = fakeGit([...cleanRepo, ['git merge-base --is-ancestor', ok()]]);
    const result = await preflightSource(
      request(githubConfig()),
      deps(githubBinding({ branch: 'dev' }), {}, git.run)
    );
    expect(result).toMatchObject({
      status: 'proceed',
      plan: { syncBinding: { owner: 'o', repo: 'r', branch: 'main' } },
    });
  });

  it('requires git', async () => {
    const git = fakeGit([
      ['git --version', { code: 127, stdout: '', stderr: '' }],
    ]);
    expect(
      await preflightSource(
        request(githubConfig()),
        deps(githubBinding(), {}, git.run)
      )
    ).toMatchObject({ status: 'blocked', code: 'source-check-failed' });
  });
});

describe('finalizeSource', () => {
  const upload = {
    projectRoot: '/proj',
    itemEndpoint: 'https://api/x',
    authorizationHeader: 'Bearer t',
    itemId: 'item',
    workspaceId: 'ws',
    deploymentId: 'dep-1',
  };

  it('stores with If-Match and records the new revision and base', async () => {
    const d = deps(null);
    const outcome = await finalizeSource(
      {
        ...upload,
        plan: { provider: 'onelake', ifMatch: '"5"', baseRevision: 5 },
      },
      d
    );
    expect(outcome).toMatchObject({ status: 'uploaded', revision: 6 });
    expect(d.store).toHaveBeenCalledWith(expect.anything(), { ifMatch: '"5"' });
    expect(d.writeState).toHaveBeenCalledWith(
      '/proj',
      expect.objectContaining({
        revision: 6,
        provider: 'onelake',
        itemId: 'item',
      }),
      Buffer.from('zip')
    );
  });

  it('leaves state alone on a 412 conflict', async () => {
    const d = deps(null, {
      store: vi.fn(async () => ({
        outcome: { status: 'conflict' as const, currentRevision: 7 },
      })),
    });
    const outcome = await finalizeSource(
      {
        ...upload,
        plan: { provider: 'onelake', ifMatch: '"5"', baseRevision: 5 },
      },
      d
    );
    expect(outcome).toEqual({ status: 'conflict', currentRevision: 7 });
    expect(d.writeState).not.toHaveBeenCalled();
  });

  it('records the deployed commit in GitHub mode, syncing the binding first', async () => {
    const d = deps(null);
    const outcome = await finalizeSource(
      {
        ...upload,
        plan: {
          provider: 'github',
          commit: HEAD,
          dirty: false,
          revision: 8,
          syncBinding: { owner: 'o', repo: 'r', branch: 'main' },
        },
      },
      d
    );
    expect(outcome).toEqual({ status: 'recorded', commit: HEAD, dirty: false });
    expect(d.store).not.toHaveBeenCalled();
    expect(d.putBinding).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'item' }),
      { provider: 'github', github: { owner: 'o', repo: 'r', branch: 'main' } },
      8
    );
    expect(d.postCommit).toHaveBeenCalledWith(expect.anything(), {
      commit: HEAD,
      dirty: false,
      deploymentId: 'dep-1',
    });
    expect(d.writeState).toHaveBeenCalledWith(
      '/proj',
      expect.objectContaining({ provider: 'github', revision: 10 }),
      null
    );
  });

  it('reports a failed commit record without throwing', async () => {
    const d = deps(null, {
      postCommit: vi.fn(async () => {
        throw new Error('nope');
      }),
    });
    const outcome = await finalizeSource(
      {
        ...upload,
        plan: { provider: 'github', commit: HEAD, dirty: true, revision: 8 },
      },
      d
    );
    expect(outcome).toMatchObject({ status: 'failed' });
  });
});
