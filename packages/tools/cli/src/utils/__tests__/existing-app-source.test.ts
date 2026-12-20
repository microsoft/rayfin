import { describe, expect, it, vi } from 'vitest';

import {
  findExistingAppSource,
  type ExistingAppSourceDeps,
} from '../existing-app-source.js';
import type { SourceBinding } from '../source-api.js';

function deps(
  binding: SourceBinding | null | Error,
  overrides: Partial<ExistingAppSourceDeps> = {}
): ExistingAppSourceDeps {
  return {
    acquireToken: vi.fn(async () => 'token'),
    resolveWorkspaceId: vi.fn(async () => 'ws-from-name'),
    findItemIdByName: vi.fn(async () => 'item-from-name'),
    getBinding: vi.fn(async () => {
      if (binding instanceof Error) throw binding;
      return binding;
    }),
    ...overrides,
  };
}

const stored: SourceBinding = {
  provider: 'onelake',
  revision: 4,
  sourceAvailable: true,
};

describe('findExistingAppSource', () => {
  it('reports stored code for an explicit workspace and item', async () => {
    const d = deps(stored);
    expect(
      await findExistingAppSource(
        { workspaceId: 'ws', itemId: 'item' },
        false,
        d
      )
    ).toEqual({
      kind: 'stored',
      workspaceId: 'ws',
      itemId: 'item',
      binding: stored,
    });
    expect(d.findItemIdByName).not.toHaveBeenCalled();
  });

  it('finds the item by project name in a named workspace', async () => {
    const d = deps(stored);
    const result = await findExistingAppSource(
      { workspaceName: 'Team', projectName: 'Budget' },
      false,
      d
    );
    expect(result).toMatchObject({
      kind: 'stored',
      workspaceId: 'ws-from-name',
      itemId: 'item-from-name',
    });
    expect(d.findItemIdByName).toHaveBeenCalledWith(
      'token',
      'ws-from-name',
      'Budget'
    );
  });

  it('treats a GitHub app as having code', async () => {
    const github: SourceBinding = {
      provider: 'github',
      revision: 2,
      github: { owner: 'o', repo: 'r', branch: 'main' },
    };
    expect(
      await findExistingAppSource(
        { workspaceId: 'ws', itemId: 'item' },
        false,
        deps(github)
      )
    ).toMatchObject({ kind: 'stored', binding: github });
  });

  it('scaffolds when nothing is stored, no app matches, or the service predates bindings', async () => {
    const lookup = { workspaceId: 'ws', itemId: 'item' };
    for (const binding of [
      { provider: 'onelake', revision: 0 } as SourceBinding,
      { provider: 'onelake', revision: 3, sourceAvailable: false },
      null,
    ] as Array<SourceBinding | null>) {
      expect(await findExistingAppSource(lookup, false, deps(binding))).toEqual(
        { kind: 'none' }
      );
    }
    expect(
      await findExistingAppSource(
        { workspaceId: 'ws', projectName: 'New' },
        false,
        deps(stored, { findItemIdByName: vi.fn(async () => undefined) })
      )
    ).toEqual({ kind: 'none' });
  });

  it('does nothing without a workspace or an app to look for', async () => {
    const d = deps(stored);
    expect(await findExistingAppSource({ itemId: 'item' }, false, d)).toEqual({
      kind: 'none',
    });
    expect(
      await findExistingAppSource({ workspaceId: 'ws' }, false, d)
    ).toEqual({ kind: 'none' });
    expect(d.acquireToken).not.toHaveBeenCalled();
  });

  it('reports unknown (and never throws) when sign-in or the lookup fails', async () => {
    expect(
      await findExistingAppSource(
        { workspaceId: 'ws', itemId: 'item' },
        false,
        deps(stored, {
          acquireToken: vi.fn(async () => {
            throw new Error('no session');
          }),
        })
      )
    ).toMatchObject({
      kind: 'unknown',
      reason: expect.stringMatching(/not signed in/),
    });
    expect(
      await findExistingAppSource(
        { workspaceName: 'Team', projectName: 'Budget' },
        false,
        deps(stored, {
          resolveWorkspaceId: vi.fn(async () => {
            throw new Error('not found');
          }),
        })
      )
    ).toMatchObject({ kind: 'unknown' });
  });

  it('explains a missing Write permission', async () => {
    const forbidden = Object.assign(new Error('Forbidden'), {
      statusCode: 403,
    });
    expect(
      await findExistingAppSource(
        { workspaceId: 'ws', itemId: 'item' },
        false,
        deps(forbidden)
      )
    ).toEqual({
      kind: 'unknown',
      workspaceId: 'ws',
      itemId: 'item',
      reason: 'you need Write access to the app to get its code',
    });
  });
});
