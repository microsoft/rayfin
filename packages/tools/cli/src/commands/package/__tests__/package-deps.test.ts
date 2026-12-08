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

import { packageFolderWithOverrides } from '../../../utils/functions-utils.js';
import {
  bundleReadsRuntimeConfig,
  createDefinitionStore,
  readSecretFileNames,
} from '../package-deps.js';

describe('package host deps', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rayfin-package-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('writes nested parts and prunes folders emptied by a removal', async () => {
    const store = createDefinitionStore(root);

    await store.write(
      'app.AppBackend/functions/functions-app.zip',
      new Uint8Array([1])
    );
    await store.write(
      'app.AppBackend/rayfin.yml',
      new TextEncoder().encode('a')
    );
    await store.remove('app.AppBackend/functions/functions-app.zip');

    expect(existsSync(join(root, 'app.AppBackend', 'functions'))).toBe(false);
    expect(
      readFileSync(join(root, 'app.AppBackend', 'rayfin.yml'), 'utf8')
    ).toBe('a');
    expect(await store.read('app.AppBackend/missing.json')).toBeNull();
  });

  it('lists nested files relative to the output folder', async () => {
    const store = createDefinitionStore(root);
    await store.write(
      'app.AppBackend/connectors/b/dab-config.json',
      new Uint8Array()
    );
    await store.write(
      'app.AppBackend/connectors/a/dab-config.json',
      new Uint8Array()
    );

    expect(await store.list('app.AppBackend/connectors')).toEqual([
      'app.AppBackend/connectors/a/dab-config.json',
      'app.AppBackend/connectors/b/dab-config.json',
    ]);
    expect(await store.list('app.AppBackend/missing')).toEqual([]);
  });

  it('refuses paths that leave the output folder', async () => {
    const store = createDefinitionStore(join(root, 'out'));

    await expect(
      store.write('../escape.txt', new Uint8Array())
    ).rejects.toThrow('Refusing to write outside');
    expect(existsSync(join(root, 'escape.txt'))).toBe(false);
  });

  it('reads secret names without their values', () => {
    const file = join(root, '.env.secrets');
    writeFileSync(
      file,
      '# comment\nSQL_SERVER=prod.db\r\n\nAPI_KEY="s3cret"\nnot-a-pair\n'
    );

    expect(readSecretFileNames(file)).toEqual(['SQL_SERVER', 'API_KEY']);
    expect(readSecretFileNames(join(root, 'absent'))).toEqual([]);
  });

  it('detects whether built scripts load rayfin.config.json', () => {
    mkdirSync(join(root, 'assets'));
    writeFileSync(
      join(root, 'index.html'),
      '<script src="rayfin.config.json">'
    );
    writeFileSync(join(root, 'assets', 'index.js'), 'fetch("/api")');
    expect(bundleReadsRuntimeConfig(root)).toBe(false);

    writeFileSync(
      join(root, 'assets', 'chunk.js'),
      'const p="/rayfin.config.json"'
    );
    expect(bundleReadsRuntimeConfig(root)).toBe(true);
  });

  it('writes the same archive bytes in every time zone', async () => {
    writeFileSync(join(root, 'index.html'), '<html></html>');
    const originalTz = process.env.TZ;
    const archives: Buffer[] = [];
    try {
      for (const tz of [
        'UTC',
        'America/New_York',
        'America/Los_Angeles',
        'Asia/Jerusalem',
      ]) {
        // The entry date is computed at module load, so load it fresh under
        // each zone, as it would be on a developer machine or a CI runner.
        process.env.TZ = tz;
        vi.resetModules();
        const { DEFINITION_ZIP_ENTRY_DATE } =
          await import('../package-deps.js');
        const zip = await packageFolderWithOverrides(
          root,
          {},
          { entryDate: DEFINITION_ZIP_ENTRY_DATE }
        );
        try {
          archives.push(readFileSync(zip.zipPath));
        } finally {
          zip.cleanup();
        }
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }

    for (const archive of archives) {
      expect(archive.equals(archives[0]!)).toBe(true);
    }
    // Local file header: DOS time at offset 10, date at 12. 1980-01-01 00:00.
    expect(archives[0]!.readUInt16LE(10)).toBe(0);
    expect(archives[0]!.readUInt16LE(12)).toBe((0 << 9) | (1 << 5) | 1);
  }, 60_000);

  it('lists only the folders directly under the output root', async () => {
    const store = createDefinitionStore(join(root, 'out'));
    expect(await store.listFolders()).toEqual([]);
    await store.write('b.AppBackend/.platform', new Uint8Array());
    await store.write('a.AppBackend/frontend/static-app.zip', new Uint8Array());

    expect(await store.listFolders()).toEqual(['a.AppBackend', 'b.AppBackend']);
  });
});
