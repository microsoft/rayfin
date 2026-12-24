import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockBuild = vi.fn();

vi.mock('esbuild', () => ({
  build: (...args: unknown[]) => mockBuild(...args),
}));

import { bundleFunctionsForDeploy } from '../functions-bundler.js';

async function withMockPlatform<T>(
  platform: NodeJS.Platform,
  fn: () => Promise<T>
): Promise<T> {
  const original = process.platform;
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', {
      value: original,
      configurable: true,
    });
  }
}

describe('bundleFunctionsForDeploy Windows esbuild policy error', () => {
  let functionsDir: string;

  beforeEach(() => {
    mockBuild.mockReset();
    functionsDir = mkdtempSync(join(tmpdir(), 'rayfin-bundler-policy-'));
    mkdirSync(join(functionsDir, 'src'), { recursive: true });
    writeFileSync(
      join(functionsDir, 'src', 'function_app.ts'),
      'export const handler = () => "ok";\n'
    );
  });

  afterEach(() => {
    rmSync(functionsDir, { recursive: true, force: true });
  });

  it('wraps Windows esbuild.exe policy spawn failure with guidance and preserves cause', async () => {
    const policyErr = Object.assign(
      new Error(
        'spawn C:\\repo\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM'
      ),
      { code: 'EPERM' }
    );
    mockBuild.mockRejectedValueOnce(policyErr);

    await withMockPlatform('win32', async () => {
      let caught: unknown;
      try {
        await bundleFunctionsForDeploy(functionsDir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { cause?: unknown };
      expect(err.message).toMatch(
        /esbuild\.exe failed to execute with a permission error/i
      );
      expect(err.message).toMatch(/IT or security administrator/i);
      expect(err.cause).toBe(policyErr);
    });
  });

  it.each(['linux', 'darwin'] as const)(
    'rethrows esbuild spawn errors unchanged on %s',
    async (platform) => {
      const policyErr = Object.assign(
        new Error(
          'spawn C:\\repo\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM'
        ),
        { code: 'EPERM' }
      );
      mockBuild.mockRejectedValueOnce(policyErr);

      await withMockPlatform(platform, async () => {
        await expect(bundleFunctionsForDeploy(functionsDir)).rejects.toBe(
          policyErr
        );
      });
    }
  );

  it('rethrows non-policy esbuild errors unchanged on Windows', async () => {
    const otherErr = new Error('Unexpected IO error');
    mockBuild.mockRejectedValueOnce(otherErr);

    await withMockPlatform('win32', async () => {
      await expect(bundleFunctionsForDeploy(functionsDir)).rejects.toBe(
        otherErr
      );
    });
  });
});
