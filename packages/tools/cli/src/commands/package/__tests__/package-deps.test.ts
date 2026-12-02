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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
});
