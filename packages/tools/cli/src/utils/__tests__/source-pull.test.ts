import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SourceBinding } from '../source-api.js';
import { refreshSourceIfBehind } from '../source-pull.js';
import {
  readSourceState,
  writeSourceState,
  zipFiles,
} from '../source-state.js';

function write(root: string, rel: string, content: string): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

const zip = (entries: Record<string, string>) =>
  zipFiles(
    new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v)]))
  );

const onelake = (revision: number): SourceBinding => ({
  provider: 'onelake',
  revision,
});

describe('refreshSourceIfBehind', () => {
  let root: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'rayfin-refresh-'));
    write(root, 'src/a.ts', 'a');
    await writeSourceState(
      root,
      { itemId: 'item', provider: 'onelake', revision: 1 },
      await zip({ 'src/a.ts': 'a' })
    );
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('keeps the sync state folder out of git', () => {
    expect(
      readFileSync(join(root, 'rayfin', '.source', '.gitignore'), 'utf8')
    ).toMatch(/^\*$/m);
  });

  it('does nothing when already at the stored revision', async () => {
    const result = await refreshSourceIfBehind(
      root,
      { itemId: 'item' },
      {
        getBinding: async () => onelake(1),
        download: async () => {
          throw new Error('should not download');
        },
      }
    );
    expect(result).toEqual({ status: 'up-to-date' });
  });

  it('fast-forwards a clean copy and records the new revision', async () => {
    const remote = await zip({ 'src/a.ts': 'A', 'src/b.ts': 'b' });
    const result = await refreshSourceIfBehind(
      root,
      { itemId: 'item' },
      {
        getBinding: async () => onelake(2),
        download: async () => ({ zip: remote, revision: 2 }),
      }
    );
    expect(result).toMatchObject({ status: 'fast-forwarded', revision: 2 });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('A');
    expect(existsSync(join(root, 'src/b.ts'))).toBe(true);
    expect((await readSourceState(root))?.revision).toBe(2);
  });

  it('fast-forwards without writing always-excluded remote files', async () => {
    const remote = await zip({ 'src/a.ts': 'A', '.env': 'SECRET=1' });
    const result = await refreshSourceIfBehind(
      root,
      { itemId: 'item' },
      {
        getBinding: async () => onelake(2),
        download: async () => ({ zip: remote, revision: 2 }),
      }
    );
    expect(result).toMatchObject({
      status: 'fast-forwarded',
      dropped: ['.env'],
    });
    expect(existsSync(join(root, '.env'))).toBe(false);
  });

  it('treats an empty OneLake record as up to date', async () => {
    const result = await refreshSourceIfBehind(
      root,
      { itemId: 'item' },
      {
        getBinding: async () => ({ ...onelake(4), sourceAvailable: false }),
        download: async () => {
          throw new Error('should not download');
        },
      }
    );
    expect(result).toEqual({ status: 'up-to-date' });
  });

  it('leaves a locally edited copy alone and reports divergence', async () => {
    write(root, 'src/a.ts', 'mine');
    const result = await refreshSourceIfBehind(
      root,
      { itemId: 'item' },
      {
        getBinding: async () => onelake(2),
        download: async () => {
          throw new Error('should not download');
        },
      }
    );
    expect(result).toMatchObject({ status: 'diverged' });
    expect(readFileSync(join(root, 'src/a.ts'), 'utf8')).toBe('mine');
  });

  it('skips GitHub-backed apps and services without bindings', async () => {
    const deps = (binding: SourceBinding | null) => ({
      getBinding: async () => binding,
      download: async () => {
        throw new Error('should not download');
      },
    });
    expect(
      await refreshSourceIfBehind(root, { itemId: 'item' }, deps(null))
    ).toEqual({
      status: 'skipped',
    });
    expect(
      await refreshSourceIfBehind(
        root,
        { itemId: 'item' },
        deps({
          provider: 'github',
          revision: 3,
          github: { owner: 'o', repo: 'r', branch: 'main' },
        })
      )
    ).toEqual({ status: 'skipped' });
  });
});
