import { describe, expect, it } from 'vitest';

import { parseRayfinYaml } from '../config/parseRayfinYaml.js';
import { resolveSourceConfig, validateSourceConfig } from '../config/source.js';

describe('validateSourceConfig', () => {
  it.each([
    undefined,
    null,
    {},
    { provider: 'onelake' },
    { provider: 'github', github: { repo: 'contoso/sales' } },
    {
      github: {
        repo: 'contoso/sales.app',
        branch: 'release/1',
        path: 'apps/x',
      },
    },
    { github: { repo: 'a/b', requireClean: true } },
  ])('accepts %j', (source) => {
    expect(validateSourceConfig(source)).toEqual([]);
  });

  it.each([
    ['source', 'github'],
    ['source.provider', { provider: 'gitlab' }],
    ['source.github', { provider: 'github' }],
    ['source.github.repo', { github: { repo: 'sales' } }],
    ['source.github.repo', { github: { repo: 'a/b/c' } }],
    ['source.github.branch', { github: { repo: 'a/b', branch: 'bad..name' } }],
    ['source.github.branch', { github: { repo: 'a/b', branch: '-x' } }],
    ['source.github.path', { github: { repo: 'a/b', path: '../up' } }],
    ['source.github.path', { github: { repo: 'a/b', path: '/abs' } }],
    [
      'source.github.requireClean',
      { github: { repo: 'a/b', requireClean: 'yes' } },
    ],
  ])('flags %s in %j', (field, source) => {
    expect(validateSourceConfig(source).map((e) => e.field)).toContain(field);
  });
});

describe('resolveSourceConfig', () => {
  it('defaults to OneLake', () => {
    expect(resolveSourceConfig(undefined)).toEqual({
      provider: 'onelake',
      declared: false,
    });
  });

  it('infers GitHub from a github block and fills defaults', () => {
    expect(
      resolveSourceConfig({
        github: { repo: 'contoso/sales', path: './apps/x/' },
      })
    ).toEqual({
      provider: 'github',
      declared: true,
      github: {
        owner: 'contoso',
        repo: 'sales',
        branch: 'main',
        path: 'apps/x',
        requireClean: false,
      },
    });
  });

  it('reads the block from rayfin.yml', () => {
    const config = parseRayfinYaml(
      [
        'id: app',
        'services: {}',
        'source:',
        '  provider: github',
        '  github:',
        '    repo: contoso/sales',
        '    branch: dev',
        '    requireClean: true',
      ].join('\n')
    );
    expect(resolveSourceConfig(config.source)).toMatchObject({
      provider: 'github',
      github: { branch: 'dev', requireClean: true },
    });
  });
});
