import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AppSourceManagedByGitHubError,
  UnsafeArchiveError,
  collectSourceFiles,
  downloadAppSource,
  extractZipSafely,
  isSourceUploadDisabledByEnv,
  packageAppSource,
  readZipFiles,
  storeAppSource,
  unsafeEntryReason,
  uploadAppSource,
} from '../app-source.js';

function write(root: string, rel: string, content = rel): void {
  const abs = join(root, ...rel.split('/'));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Build a stored (uncompressed) zip with arbitrary entry names and Unix
 * modes, bypassing the name sanitization zip libraries apply.
 */
function rawZip(
  entries: { name: string; data?: string; mode?: number }[]
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.data ?? '', 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, end]);
}

describe('app source packaging', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rayfin-src-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('honors the root .gitignore', async () => {
    write(root, '.gitignore', 'dist\n*.log\n!keep.log\n');
    write(root, 'src/main.ts');
    write(root, 'dist/bundle.js');
    write(root, 'debug.log');
    write(root, 'keep.log');

    expect(await collectSourceFiles(root)).toEqual([
      '.gitignore',
      'keep.log',
      'src/main.ts',
    ]);
  });

  it('applies nested .gitignore files relative to their directory', async () => {
    write(root, '.gitignore', 'secret.txt\n');
    write(root, 'app/.gitignore', 'generated/\n!secret.txt\n');
    write(root, 'app/generated/out.js');
    write(root, 'app/index.ts');
    write(root, 'app/secret.txt');
    write(root, 'secret.txt');
    write(root, 'other/generated/kept.js');

    expect(await collectSourceFiles(root)).toEqual([
      '.gitignore',
      'app/.gitignore',
      'app/index.ts',
      'app/secret.txt',
      'other/generated/kept.js',
    ]);
  });

  it('always excludes dependencies, VCS metadata, secrets and CLI state', async () => {
    // A .gitignore that tries to re-include forced excludes changes nothing.
    write(root, '.gitignore', '!node_modules\n!.env\n');
    write(root, 'node_modules/pkg/index.js');
    write(root, 'packages/a/node_modules/dep/index.js');
    write(root, '.git/HEAD');
    write(root, '.env');
    write(root, '.env.production');
    write(root, '.env.local');
    write(root, '.env.example');
    write(root, 'rayfin/.env');
    write(root, 'rayfin/.deployments.json');
    write(root, 'rayfin/.temp/cache');
    write(root, 'rayfin/rayfin.yml');
    write(root, 'public/rayfin.config.json');
    write(root, 'rayfin/functions/local.settings.json');
    write(root, '.npmrc');
    write(root, 'packages/web/.yarnrc.yml');
    write(root, 'package.json');

    expect(await collectSourceFiles(root)).toEqual([
      '.env.example',
      '.gitignore',
      'package.json',
      'rayfin/rayfin.yml',
    ]);
  });

  it('does not follow symbolic links', async () => {
    write(root, 'real/file.txt');
    let linked = true;
    try {
      symlinkSync(join(root, 'real'), join(root, 'link'), 'junction');
    } catch {
      linked = false;
    }
    const files = await collectSourceFiles(root);
    expect(files).toEqual(['real/file.txt']);
    if (linked)
      expect(lstatSync(join(root, 'link')).isSymbolicLink()).toBe(true);
  });

  it('round-trips through package and safe extract', async () => {
    write(root, '.gitignore', 'dist/\n');
    write(root, 'package.json', '{"name":"app"}');
    write(root, 'src/deep/nested/file.ts', 'export {}');
    write(root, 'dist/out.js');
    write(root, 'node_modules/x/index.js');

    const pkg = await packageAppSource(root);
    expect(pkg.status).toBe('packaged');
    if (pkg.status !== 'packaged') return;
    expect(pkg.fileCount).toBe(3);

    const target = mkdtempSync(join(tmpdir(), 'rayfin-pull-'));
    try {
      const written = await extractZipSafely(pkg.zip, target);
      expect(written.sort()).toEqual([
        '.gitignore',
        'package.json',
        'src/deep/nested/file.ts',
      ]);
      expect(
        readFileSync(join(target, 'src/deep/nested/file.ts'), 'utf8')
      ).toBe('export {}');
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('reports too-large instead of building an oversized archive', async () => {
    write(root, 'big.bin', 'x'.repeat(4096));
    const pkg = await packageAppSource(root, { maxBytes: 16 });
    expect(pkg).toMatchObject({ status: 'too-large', limitBytes: 16 });
  });

  it('reports an empty project', async () => {
    write(root, 'node_modules/only.js');
    expect(await packageAppSource(root)).toEqual({ status: 'empty' });
  });
});

describe('extractZipSafely', () => {
  let target: string;

  beforeEach(() => {
    target = mkdtempSync(join(tmpdir(), 'rayfin-extract-'));
  });

  afterEach(() => {
    rmSync(target, { recursive: true, force: true });
  });

  it.each([
    ['../escape.txt'],
    ['a/../../escape.txt'],
    ['/abs.txt'],
    ['C:/win.txt'],
    ['a\\..\\..\\escape.txt'],
  ])('rejects %s and writes nothing', async (name) => {
    const zip = rawZip([
      { name: 'ok.txt', data: 'ok' },
      { name, data: 'bad' },
    ]);
    await expect(extractZipSafely(zip, target)).rejects.toBeInstanceOf(
      UnsafeArchiveError
    );
    expect(() => lstatSync(join(target, 'ok.txt'))).toThrow();
  });

  it('rejects symbolic link entries', async () => {
    const zip = rawZip([{ name: 'link', data: '/etc/passwd', mode: 0o120777 }]);
    await expect(extractZipSafely(zip, target)).rejects.toThrow(
      /symbolic link/
    );
  });

  it('rejects archives that expand past the size cap', async () => {
    const zip = rawZip([{ name: 'a.txt', data: 'x'.repeat(100) }]);
    await expect(
      extractZipSafely(zip, target, { maxBytes: 10 })
    ).rejects.toThrow(/allowed size/);
  });

  it('rejects data that is not a zip', async () => {
    await expect(
      extractZipSafely(Buffer.from('not a zip'), target)
    ).rejects.toBeInstanceOf(UnsafeArchiveError);
  });

  it('classifies unsafe names', () => {
    expect(unsafeEntryReason('src/a.ts')).toBeUndefined();
    expect(unsafeEntryReason('..foo/a.ts')).toBeUndefined();
    expect(unsafeEntryReason('D:evil')).toBe('drive-letter path');
  });

  it('drops always-excluded entries and reports them', async () => {
    const zip = rawZip([
      { name: 'src/a.ts', data: 'a' },
      { name: '.env', data: 'SECRET=1' },
      { name: './.npmrc', data: 'token' },
      { name: 'node_modules/x.js', data: 'x' },
    ]);
    const extracted: string[][] = [];
    await extractZipSafely(zip, target, {
      onDropped: (paths) => extracted.push(paths),
    });
    expect(readFileSync(join(target, 'src', 'a.ts'), 'utf8')).toBe('a');
    expect(existsSync(join(target, '.env'))).toBe(false);
    expect(existsSync(join(target, '.npmrc'))).toBe(false);
    expect(existsSync(join(target, 'node_modules'))).toBe(false);
    expect(extracted).toEqual([['.env', '.npmrc', 'node_modules/x.js']]);

    const read: string[][] = [];
    const files = await readZipFiles(zip, {
      onDropped: (paths) => read.push(paths),
    });
    expect([...files.keys()]).toEqual(['src/a.ts']);
    expect(read).toEqual(extracted);
  });

  it.each([
    ['.git/config'],
    ['sub/.git/HEAD'],
    ['.GIT/x'],
    ['rayfin/.source/state.json'],
  ])('hard-rejects the protected path %s', async (name) => {
    const zip = rawZip([
      { name: 'ok.txt', data: 'ok' },
      { name, data: 'bad' },
    ]);
    await expect(extractZipSafely(zip, target)).rejects.toBeInstanceOf(
      UnsafeArchiveError
    );
    await expect(readZipFiles(zip)).rejects.toBeInstanceOf(UnsafeArchiveError);
    expect(existsSync(join(target, 'ok.txt'))).toBe(false);
  });
});

describe('source upload', () => {
  let root: string;
  const request = (projectRoot: string) => ({
    projectRoot,
    itemEndpoint: 'https://api.example/workspaces/ws/appBackends/item/',
    authorizationHeader: 'Bearer t',
    itemId: 'item',
    deploymentId: 'deploy-20260506.1',
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rayfin-upload-'));
    write(root, 'package.json', '{}');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  it('POSTs the zip to __private/source with the moniker header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, sha256: 'abc' }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await uploadAppSource(request(root));

    expect(outcome).toMatchObject({
      status: 'uploaded',
      fileCount: 1,
      sha256: 'abc',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      'https://api.example/workspaces/ws/appBackends/item/__private/source?deploymentId=deploy-20260506.1'
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer t',
      'Content-Type': 'application/zip',
      'X-Ms-Workload-Resource-Moniker': 'item',
    });
  });

  it('quietly skips when the service returns 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    );
    expect(await uploadAppSource(request(root))).toEqual({
      status: 'skipped',
      reason: 'not-enabled',
    });
  });

  it('omits a deployment id the service would reject', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await uploadAppSource({ ...request(root), deploymentId: 'dep 1' });

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.example/workspaces/ws/appBackends/item/__private/source'
    );
  });

  it('reports a service-side 413 as too large', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 413 }))
    );
    expect(await uploadAppSource(request(root))).toMatchObject({
      status: 'skipped',
      reason: 'too-large',
    });
  });

  it('reports other failures without throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ message: 'nope' }), { status: 403 })
        )
    );
    const outcome = await uploadAppSource(request(root));
    expect(outcome.status).toBe('failed');
  });

  it('honors RAYFIN_SKIP_SOURCE_UPLOAD', () => {
    expect(
      isSourceUploadDisabledByEnv({ RAYFIN_SKIP_SOURCE_UPLOAD: '1' })
    ).toBe(true);
    expect(
      isSourceUploadDisabledByEnv({ RAYFIN_SKIP_SOURCE_UPLOAD: 'true' })
    ).toBe(true);
    expect(
      isSourceUploadDisabledByEnv({ RAYFIN_SKIP_SOURCE_UPLOAD: '0' })
    ).toBe(false);
    expect(isSourceUploadDisabledByEnv({})).toBe(false);
  });

  it('maps download 404 and 403 to distinct errors', async () => {
    const target = {
      itemEndpoint: 'https://api.example/x',
      authorizationHeader: 'Bearer t',
      itemId: 'item',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 404 }))
    );
    await expect(downloadAppSource(target)).rejects.toMatchObject({
      statusCode: 404,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response('', { status: 403 }))
    );
    await expect(downloadAppSource(target)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  it('sends If-Match and reads the new revision', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ sha256: 'abc', revision: 5 }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const result = await storeAppSource(request(root), { ifMatch: '"4"' });

    expect(result.outcome).toMatchObject({ status: 'uploaded', revision: 5 });
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      'If-Match': '"4"',
    });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/[?&]ifMatch=4(&|$)/);
    expect([...(await readZipFiles(result.zip!)).keys()]).toEqual([
      'package.json',
    ]);
  });

  it('reads the new revision from the response header', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('{}', {
          status: 200,
          headers: { 'X-Rayfin-Source-Revision': '6' },
        })
      )
    );

    const result = await storeAppSource(request(root), { ifMatch: '*' });

    expect(result.outcome).toMatchObject({ status: 'uploaded', revision: 6 });
  });

  it('reports a 412 as a conflict with who updated the source', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'SourceConflict' } }), {
          status: 412,
          headers: {
            'X-Rayfin-Source-Revision': '7',
            'X-Rayfin-Source-Updated-By': 'ana@contoso.com',
          },
        })
      )
    );
    const { outcome } = await storeAppSource(request(root), { ifMatch: '"6"' });
    expect(outcome).toEqual({
      status: 'conflict',
      currentRevision: 7,
      updatedBy: 'ana@contoso.com',
    });
  });

  it('skips the upload when the code lives in GitHub (409)', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(
            JSON.stringify({ error: { code: 'SourceManagedByGitHub' } }),
            { status: 409, headers: { 'X-Rayfin-Source-Provider': 'github' } }
          )
        )
    );
    const { outcome } = await storeAppSource(request(root), {});
    expect(outcome).toEqual({ status: 'skipped', reason: 'managed-by-github' });
  });

  it('reads the revision on download and maps 409 to the GitHub error', async () => {
    const target = {
      itemEndpoint: 'https://api.example/x',
      authorizationHeader: 'Bearer t',
      itemId: 'item',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1, 2]), {
          status: 200,
          headers: { 'X-Rayfin-Source-Revision': '3' },
        })
      )
    );
    expect((await downloadAppSource(target)).revision).toBe(3);

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('', {
          status: 409,
          headers: {
            'X-Rayfin-Source-Repo': 'o/r',
            'X-Rayfin-Source-Branch': 'dev',
          },
        })
      )
    );
    const error = await downloadAppSource(target).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppSourceManagedByGitHubError);
    expect((error as AppSourceManagedByGitHubError).details).toEqual({
      repo: 'o/r',
      branch: 'dev',
    });
  });

  it('never packages local sync state', async () => {
    write(root, 'rayfin/.source/state.json', '{}');
    write(root, 'rayfin/.source/base.zip', 'zip');
    expect(await collectSourceFiles(root)).toEqual(['package.json']);
  });
});
