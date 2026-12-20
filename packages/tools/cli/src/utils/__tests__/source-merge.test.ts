import { describe, expect, it } from 'vitest';

import {
  classifyFreshness,
  describeProviderMismatch,
  hasNoStoredSource,
} from '../source-freshness.js';
import {
  findConflictMarkers,
  isBinary,
  mergeSourceTrees,
  mergeText,
} from '../source-merge.js';

const buf = (text: string): Buffer => Buffer.from(text);
const tree = (entries: Record<string, string | Buffer>) =>
  new Map(
    Object.entries(entries).map(([path, value]) => [
      path,
      typeof value === 'string' ? buf(value) : value,
    ])
  );

describe('classifyFreshness', () => {
  const clean = async () => true;
  const dirty = async () => false;

  it('is up to date when nothing is stored or revisions match', async () => {
    expect(
      await classifyFreshness({
        serverRevision: 0,
        localRevision: undefined,
        isLocalClean: dirty,
      })
    ).toBe('up-to-date');
    expect(
      await classifyFreshness({
        serverRevision: 3,
        localRevision: 3,
        isLocalClean: dirty,
      })
    ).toBe('up-to-date');
  });

  it('can fast-forward when behind with no local edits', async () => {
    expect(
      await classifyFreshness({
        serverRevision: 4,
        localRevision: 3,
        isLocalClean: clean,
      })
    ).toBe('fast-forward');
  });

  it('has diverged when behind with local edits or no known base', async () => {
    expect(
      await classifyFreshness({
        serverRevision: 4,
        localRevision: 3,
        isLocalClean: dirty,
      })
    ).toBe('diverged');
    expect(
      await classifyFreshness({
        serverRevision: 4,
        localRevision: undefined,
        isLocalClean: clean,
      })
    ).toBe('diverged');
  });

  it('is up to date when the OneLake record holds no snapshot', async () => {
    const binding = {
      provider: 'onelake' as const,
      revision: 6,
      sourceAvailable: false,
    };
    expect(hasNoStoredSource(binding)).toBe(true);
    expect(hasNoStoredSource({ ...binding, sourceAvailable: true })).toBe(
      false
    );
    expect(hasNoStoredSource({ provider: 'onelake', revision: 6 })).toBe(false);
    expect(hasNoStoredSource({ ...binding, provider: 'github' })).toBe(false);
    expect(
      await classifyFreshness({
        serverRevision: 6,
        localRevision: undefined,
        isLocalClean: dirty,
        nothingStored: hasNoStoredSource(binding),
      })
    ).toBe('up-to-date');
  });
});

describe('describeProviderMismatch', () => {
  const onelake = { provider: 'onelake' as const, declared: false };
  const github = {
    provider: 'github' as const,
    declared: true as const,
    github: { owner: 'o', repo: 'r', branch: 'main', requireClean: false },
  };
  const ghBinding = {
    provider: 'github' as const,
    revision: 2,
    github: { owner: 'o', repo: 'r', branch: 'dev' },
  };

  it('points a stale OneLake copy at the GitHub repository', () => {
    expect(describeProviderMismatch(onelake, ghBinding)).toMatch(
      /lives in GitHub \(github\.com\/o\/r\)/
    );
  });

  it('asks to connect when rayfin.yml says GitHub but the app uses OneLake', () => {
    expect(
      describeProviderMismatch(github, { provider: 'onelake', revision: 1 })
    ).toMatch(/rayfin source connect github --repo o\/r/);
  });

  it('accepts branch differences and rejects a different repository', () => {
    expect(describeProviderMismatch(github, ghBinding)).toBeUndefined();
    expect(
      describeProviderMismatch(github, {
        ...ghBinding,
        github: { owner: 'o', repo: 'other', branch: 'main' },
      })
    ).toMatch(/github\.com\/o\/other/);
  });
});

describe('mergeText', () => {
  it('merges non-overlapping edits cleanly', () => {
    expect(mergeText('A\nb\nc\n', 'a\nb\nc\n', 'a\nb\nC\n')).toEqual({
      text: 'A\nb\nC\n',
      conflict: false,
    });
  });

  it('writes standard markers for overlapping edits', () => {
    const merged = mergeText('a\nmine\nc\n', 'a\nb\nc\n', 'a\ntheirs\nc\n');
    expect(merged.conflict).toBe(true);
    expect(merged.text).toBe(
      'a\n<<<<<<< local\nmine\n=======\ntheirs\n>>>>>>> remote\nc\n'
    );
  });

  it('keeps CRLF line endings', () => {
    expect(
      mergeText('A\r\nx\r\nb\r\n', 'a\r\nx\r\nb\r\n', 'a\r\nx\r\nB\r\n').text
    ).toBe('A\r\nx\r\nB\r\n');
  });
});

describe('mergeSourceTrees', () => {
  it('fast-forwards when local equals base', () => {
    const base = tree({ 'a.ts': 'a', 'gone.ts': 'x' });
    const result = mergeSourceTrees({
      base,
      local: base,
      remote: tree({ 'a.ts': 'A', 'new.ts': 'n' }),
    });
    expect([...result.writes.keys()].sort()).toEqual(['a.ts', 'new.ts']);
    expect(result.deletes).toEqual(['gone.ts']);
    expect(result.conflicts).toEqual([]);
  });

  it('keeps local-only files and local edits the remote did not touch', () => {
    const result = mergeSourceTrees({
      base: tree({ 'a.ts': 'a' }),
      local: tree({ 'a.ts': 'mine', 'scratch.ts': 's' }),
      remote: tree({ 'a.ts': 'a' }),
    });
    expect(result.writes.size).toBe(0);
    expect(result.deletes).toEqual([]);
  });

  it('keeps local binaries and writes the remote one alongside', () => {
    const result = mergeSourceTrees({
      base: tree({ 'logo.png': Buffer.from([0, 1]) }),
      local: tree({ 'logo.png': Buffer.from([0, 2]) }),
      remote: tree({ 'logo.png': Buffer.from([0, 3]) }),
    });
    expect(result.conflicts).toEqual([
      { path: 'logo.png', kind: 'binary', sidecar: 'logo.png.remote' },
    ]);
    expect(result.writes.get('logo.png.remote')).toEqual(Buffer.from([0, 3]));
    expect(result.writes.has('logo.png')).toBe(false);
  });

  it('restores a locally deleted file that was changed remotely', () => {
    const result = mergeSourceTrees({
      base: tree({ 'a.ts': 'a' }),
      local: tree({}),
      remote: tree({ 'a.ts': 'changed' }),
    });
    expect(result.conflicts).toEqual([
      { path: 'a.ts', kind: 'deleted-locally' },
    ]);
    expect(result.writes.get('a.ts')?.toString()).toBe('changed');
  });

  it('keeps a locally edited file that was deleted remotely', () => {
    const result = mergeSourceTrees({
      base: tree({ 'a.ts': 'a' }),
      local: tree({ 'a.ts': 'edited' }),
      remote: tree({}),
    });
    expect(result.conflicts).toEqual([
      { path: 'a.ts', kind: 'deleted-remotely' },
    ]);
    expect(result.deletes).toEqual([]);
  });

  it('detects binary content by NUL bytes', () => {
    expect(isBinary(Buffer.from('text'))).toBe(false);
    expect(isBinary(Buffer.from([65, 0, 66]))).toBe(true);
  });
});

describe('findConflictMarkers', () => {
  it('lists text files that still hold both pull markers', () => {
    const merged = mergeText('a\nmine\n', 'a\nb\n', 'a\ntheirs\n').text;
    expect(
      findConflictMarkers(
        tree({
          'b.md': merged.replace(/\n/g, '\r\n'),
          'a.md': merged,
          'ok.md': '<<<<<<< local only\n',
          'bin.dat': Buffer.from([0, 1, 2]),
        })
      )
    ).toEqual(['a.md', 'b.md']);
  });
});
