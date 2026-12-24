import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSpawnSafe = vi.fn();

vi.mock('../utils/platform-utils.js', async (importActual) => {
  const actual =
    await importActual<typeof import('../utils/platform-utils.js')>();
  return {
    ...actual,
    spawnSafe: (...args: unknown[]) => mockSpawnSafe(...args),
  };
});

import { init } from '../commands/init.js';
import { createRootCommand } from '../root-command.js';

function createCliWithInit() {
  const program = createRootCommand();
  program.exitOverride();
  program.addCommand(init());
  return program;
}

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

function createStubChild(
  behavior:
    | { type: 'close'; code: number; stderr?: string }
    | { type: 'error'; error: Error }
): EventEmitter & { stderr: EventEmitter } {
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  child.stderr = new EventEmitter();
  setImmediate(() => {
    if (behavior.type === 'close') {
      if (behavior.stderr) {
        child.stderr.emit('data', Buffer.from(behavior.stderr));
      }
      child.emit('close', behavior.code);
    } else {
      child.emit('error', behavior.error);
    }
  });
  return child;
}

describe('rayfin init runNpmInstall Windows esbuild policy guidance (#27)', () => {
  let testDir: string;

  beforeEach(() => {
    mockSpawnSafe.mockReset();
    testDir = join(
      tmpdir(),
      `rayfin-init-esbuild-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testDir, { recursive: true });
    writeFileSync(
      join(testDir, 'package.json'),
      JSON.stringify({ name: 'test-app', version: '1.0.0' }, null, 2),
      'utf8'
    );
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('prints the Windows esbuild policy hint exactly once on close failure and forwards stderr', async () => {
    await withMockPlatform('win32', async () => {
      mockSpawnSafe.mockImplementation(() =>
        createStubChild({
          type: 'close',
          code: 1,
          stderr:
            'npm error Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM\n',
        })
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        const program = createCliWithInit();
        await program.parseAsync(
          ['--yes', 'init', testDir, '--project-name', 'test-app'],
          { from: 'user' }
        );

        const combined = [
          ...warnSpy.mock.calls.flat(),
          ...errSpy.mock.calls.flat(),
        ].join('\n');
        const matches =
          combined.match(
            /esbuild\.exe failed to execute with a permission error/g
          ) ?? [];
        expect(matches).toHaveLength(1);
        expect(combined).toContain('Exit code: 1');
        expect(combined).toContain('IT or security administrator');
        expect(
          stderrSpy.mock.calls.some((call) =>
            String(call[0]).includes('esbuild.exe EPERM')
          )
        ).toBe(true);
      } finally {
        warnSpy.mockRestore();
        errSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    });
  });

  it('prints the Windows esbuild policy hint exactly once on spawn error event', async () => {
    await withMockPlatform('win32', async () => {
      mockSpawnSafe.mockImplementation(() =>
        createStubChild({
          type: 'error',
          error: Object.assign(
            new Error(
              'spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM'
            ),
            { code: 'EPERM' }
          ),
        })
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const program = createCliWithInit();
        await program.parseAsync(
          ['--yes', 'init', testDir, '--project-name', 'test-app'],
          { from: 'user' }
        );

        const combined = [
          ...warnSpy.mock.calls.flat(),
          ...errSpy.mock.calls.flat(),
        ].join('\n');
        const matches =
          combined.match(
            /esbuild\.exe failed to execute with a permission error/g
          ) ?? [];
        expect(matches).toHaveLength(1);
        expect(combined).toContain('Failed to spawn npm');
      } finally {
        warnSpy.mockRestore();
        errSpy.mockRestore();
      }
    });
  });

  it.each(['linux', 'darwin'] as const)(
    'does not print Windows esbuild policy guidance on %s',
    async (platform) => {
      await withMockPlatform(platform, async () => {
        mockSpawnSafe.mockImplementation(() =>
          createStubChild({
            type: 'close',
            code: 1,
            stderr:
              'npm error Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM\n',
          })
        );

        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const stderrSpy = vi
          .spyOn(process.stderr, 'write')
          .mockImplementation(() => true);

        try {
          const program = createCliWithInit();
          await program.parseAsync(
            ['--yes', 'init', testDir, '--project-name', 'test-app'],
            { from: 'user' }
          );

          const combined = [
            ...warnSpy.mock.calls.flat(),
            ...errSpy.mock.calls.flat(),
          ].join('\n');
          expect(combined).not.toMatch(/esbuild\.exe failed to execute/i);
          expect(combined).not.toMatch(/Unblock-File/i);
        } finally {
          warnSpy.mockRestore();
          errSpy.mockRestore();
          stderrSpy.mockRestore();
        }
      });
    }
  );

  it('does not write policy hints to stdout in --json mode', async () => {
    await withMockPlatform('win32', async () => {
      mockSpawnSafe.mockImplementation(() =>
        createStubChild({
          type: 'close',
          code: 1,
          stderr:
            'npm error Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM\n',
        })
      );

      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation(() => true);
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      try {
        const program = createCliWithInit();
        await program.parseAsync(
          ['--yes', '--json', 'init', testDir, '--project-name', 'test-app'],
          { from: 'user' }
        );

        const stdoutText = stdoutSpy.mock.calls
          .map((c) => String(c[0]))
          .join('');
        expect(stdoutText).not.toMatch(/esbuild\.exe failed to execute/i);
        expect(stdoutText).not.toMatch(/Unblock-File/i);
      } finally {
        stdoutSpy.mockRestore();
        stderrSpy.mockRestore();
      }
    });
  });

  it('completes cleanly when npm install succeeds (code 0)', async () => {
    mockSpawnSafe.mockImplementation(() =>
      createStubChild({ type: 'close', code: 0 })
    );

    const program = createCliWithInit();
    await program.parseAsync(
      ['--yes', 'init', testDir, '--project-name', 'test-app'],
      { from: 'user' }
    );

    expect(mockSpawnSafe).toHaveBeenCalled();
  });

  it('does not attach a Windows policy hint for non-policy spawn error events', async () => {
    await withMockPlatform('win32', async () => {
      mockSpawnSafe.mockImplementation(() =>
        createStubChild({
          type: 'error',
          error: Object.assign(new Error('spawn npm ENOENT'), {
            code: 'ENOENT',
          }),
        })
      );

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const program = createCliWithInit();
        await program.parseAsync(
          ['--yes', 'init', testDir, '--project-name', 'test-app'],
          { from: 'user' }
        );

        const combined = [
          ...warnSpy.mock.calls.flat(),
          ...errSpy.mock.calls.flat(),
        ].join('\n');
        expect(combined).toContain('Failed to spawn npm');
        expect(combined).not.toMatch(/esbuild\.exe was blocked/i);
      } finally {
        warnSpy.mockRestore();
        errSpy.mockRestore();
      }
    });
  });
});
