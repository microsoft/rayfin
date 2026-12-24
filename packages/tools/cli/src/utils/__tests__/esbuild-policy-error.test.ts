import { describe, expect, it } from 'vitest';

import {
  classifyEsbuildWindowsExecutionBlock,
  formatEsbuildWindowsExecutionHint,
  getEsbuildWindowsExecutionHint,
} from '../esbuild-policy-error.js';

describe('esbuild-policy-error', () => {
  describe('classifyEsbuildWindowsExecutionBlock', () => {
    it('classifies explicit Windows execution-policy blocks as policy', () => {
      expect(
        classifyEsbuildWindowsExecutionBlock(
          'esbuild.exe failed: This program is blocked by group policy (error 1260)',
          'win32'
        )
      ).toBe('policy');

      expect(
        classifyEsbuildWindowsExecutionBlock(
          'esbuild.exe failed with 0x800711c7',
          'win32'
        )
      ).toBe('policy');

      expect(
        classifyEsbuildWindowsExecutionBlock(
          [
            'Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe failed',
            'This program is blocked by group policy.',
          ].join('\n'),
          'win32'
        )
      ).toBe('policy');
    });

    it('classifies generic spawn/exec permission failures as execution-permission (indeterminate cause)', () => {
      expect(
        classifyEsbuildWindowsExecutionBlock(
          'npm error Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM',
          'win32'
        )
      ).toBe('execution-permission');

      const syscallErr = Object.assign(new Error('spawn EACCES'), {
        code: 'EACCES',
        syscall:
          'spawn C:\\app\\node_modules\\@esbuild\\win32-x64\\esbuild.exe',
      });
      expect(classifyEsbuildWindowsExecutionBlock(syscallErr, 'win32')).toBe(
        'execution-permission'
      );

      const localizedSpawnErr = Object.assign(
        new Error('spawn esbuild.exe falhou'),
        { errno: -4048 }
      );
      expect(
        classifyEsbuildWindowsExecutionBlock(localizedSpawnErr, 'win32')
      ).toBe('execution-permission');
    });

    it('classifies antivirus or PUA detections as antivirus with higher precedence than generic spawn permission', () => {
      const avStderr = [
        'Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM',
        'Operation did not complete successfully because the file contains a virus or potentially unwanted software',
      ].join('\n');
      expect(classifyEsbuildWindowsExecutionBlock(avStderr, 'win32')).toBe(
        'antivirus'
      );

      expect(
        classifyEsbuildWindowsExecutionBlock(
          'spawn esbuild.exe failed with 0x800700e1 (error 225)',
          'win32'
        )
      ).toBe('antivirus');
    });

    it('detects nested cause chains and handles circular causes safely without stack overflow', () => {
      const root = new Error('spawn esbuild.exe EPERM');
      const wrapped = new Error('Bundle failed', { cause: root });
      expect(classifyEsbuildWindowsExecutionBlock(wrapped, 'win32')).toBe(
        'execution-permission'
      );

      const a: Error & { cause?: unknown } = new Error('outer');
      const b: Error & { cause?: unknown } = new Error('inner', { cause: a });
      a.cause = b;
      expect(classifyEsbuildWindowsExecutionBlock(a, 'win32')).toBeUndefined();
    });

    it('rejects EPERM unlink on esbuild.exe (file operation, not execution block)', () => {
      const stderr =
        "npm error EPERM: operation not permitted, unlink 'C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe'";
      expect(
        classifyEsbuildWindowsExecutionBlock(stderr, 'win32')
      ).toBeUndefined();

      const structuredUnlink = Object.assign(new Error('EPERM unlink'), {
        code: 'EPERM',
        syscall: 'unlink',
        path: 'C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe',
      });
      expect(
        classifyEsbuildWindowsExecutionBlock(structuredUnlink, 'win32')
      ).toBeUndefined();
    });

    it('rejects @esbuild/win32-x64 install log followed by EACCES on package-lock.json', () => {
      const stderr = [
        'npm info installing @esbuild/win32-x64@0.28.1',
        "npm error EACCES: permission denied, open 'C:\\proj\\package-lock.json'",
      ].join('\n');
      expect(
        classifyEsbuildWindowsExecutionBlock(stderr, 'win32')
      ).toBeUndefined();
    });

    it.each(['open', 'read', 'write', 'unlink', 'rename'])(
      'rejects %s file operation error on esbuild.exe without execution-block evidence',
      (op) => {
        const stderr = `npm error EPERM: operation not permitted, ${op} 'C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe'`;
        expect(
          classifyEsbuildWindowsExecutionBlock(stderr, 'win32')
        ).toBeUndefined();
      }
    );

    it('rejects legitimate esbuild reference followed by permission error on an unrelated file', () => {
      const stderr = [
        'Using binary C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe',
        "Error: EPERM: operation not permitted, open 'C:\\proj\\dist\\bundle.js'",
      ].join('\n');
      expect(
        classifyEsbuildWindowsExecutionBlock(stderr, 'win32')
      ).toBeUndefined();
    });

    it('returns undefined on non-Windows platforms and for unrelated or empty inputs', () => {
      const stderr = 'spawn esbuild.exe EPERM';
      expect(
        classifyEsbuildWindowsExecutionBlock(stderr, 'linux')
      ).toBeUndefined();
      expect(
        classifyEsbuildWindowsExecutionBlock(stderr, 'darwin')
      ).toBeUndefined();
      expect(
        classifyEsbuildWindowsExecutionBlock(
          'esbuild.exe: syntax error',
          'win32'
        )
      ).toBeUndefined();
      expect(classifyEsbuildWindowsExecutionBlock('', 'win32')).toBeUndefined();
      expect(
        classifyEsbuildWindowsExecutionBlock(null, 'win32')
      ).toBeUndefined();
    });

    it('classifies Windows Defender Application Control as policy, not antivirus (string and Error)', () => {
      const msg =
        'spawn esbuild.exe blocked by Windows Defender Application Control';
      expect(classifyEsbuildWindowsExecutionBlock(msg, 'win32')).toBe('policy');
      expect(
        classifyEsbuildWindowsExecutionBlock(new Error(msg), 'win32')
      ).toBe('policy');
    });

    it('classifies spawn EACCES Access is denied prose as execution-permission (string and Error)', () => {
      const msg = 'spawn esbuild.exe EACCES: Access is denied';
      expect(classifyEsbuildWindowsExecutionBlock(msg, 'win32')).toBe(
        'execution-permission'
      );
      expect(
        classifyEsbuildWindowsExecutionBlock(
          Object.assign(new Error(msg), { code: 'EACCES' }),
          'win32'
        )
      ).toBe('execution-permission');
    });

    it('rejects file operation unlink even with policy text (string and Error parity)', () => {
      const msg = 'unlink esbuild.exe blocked by group policy';
      expect(
        classifyEsbuildWindowsExecutionBlock(msg, 'win32')
      ).toBeUndefined();
      expect(
        classifyEsbuildWindowsExecutionBlock(
          Object.assign(new Error(msg), { syscall: 'unlink' }),
          'win32'
        )
      ).toBeUndefined();
      expect(
        classifyEsbuildWindowsExecutionBlock(new Error(msg), 'win32')
      ).toBeUndefined();
    });
  });

  describe('formatEsbuildWindowsExecutionHint / getEsbuildWindowsExecutionHint', () => {
    it('never recommends Unblock-File for antivirus detections and directs review to security administrators', () => {
      const hint = getEsbuildWindowsExecutionHint(
        'Error: spawn C:\\proj\\node_modules\\@esbuild\\win32-x64\\esbuild.exe failed: Operation did not complete successfully because the file contains a virus or potentially unwanted software',
        'win32'
      );
      expect(hint).toBeDefined();
      expect(hint).not.toMatch(/Unblock-File/i);
      expect(hint).toMatch(/antivirus|Windows Defender/i);
      expect(hint).toMatch(/IT or security administrator/i);
    });

    it('never recommends Unblock-File for explicit corporate policy blocks', () => {
      const hint = formatEsbuildWindowsExecutionHint('policy');
      expect(hint).not.toMatch(/Unblock-File/i);
      expect(hint).toMatch(/AppLocker, WDAC, or Group Policy/i);
      expect(hint).toMatch(/IT or security administrator/i);
      expect(hint).toMatch(/WSL/i);
    });

    it('uses non-categorical defensive wording and static example paths (never log-scraped paths) for execution-permission failures', () => {
      const hintX64 = getEsbuildWindowsExecutionHint(
        'spawn C:\\custom\\secret-dir\\node_modules\\@esbuild\\win32-x64\\esbuild.exe EPERM',
        'win32',
        'x64'
      );
      expect(hintX64).toBeDefined();
      expect(hintX64).toContain('permission error (EPERM/EACCES)');
      expect(hintX64).toContain('Mark-of-the-Web');
      expect(hintX64).toContain(
        "Unblock-File -Path 'node_modules\\@esbuild\\win32-x64\\esbuild.exe'"
      );
      expect(hintX64).not.toContain('secret-dir');
      expect(hintX64).toContain('IT or security administrator');

      const hintArm64 = formatEsbuildWindowsExecutionHint(
        'execution-permission',
        'arm64'
      );
      expect(hintArm64).toContain(
        "Unblock-File -Path 'node_modules\\@esbuild\\win32-arm64\\esbuild.exe'"
      );
    });
  });
});
