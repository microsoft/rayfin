import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDefinitionStore, readSecretFileNames } from '../package-deps.js';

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
});
