/**
 * Contextually classify Windows execution failures targeting `esbuild.exe`
 * (explicit execution-policy blocks, antivirus/PUA detections, or indeterminate
 * spawn/exec permission failures) while rejecting unrelated errors and file
 * operations (`unlink`, `open`, `read`, `write`, `rename`, etc.).
 */

export type EsbuildWindowsExecutionBlockKind =
  | 'policy'
  | 'antivirus'
  | 'execution-permission';

const ESBUILD_REFERENCE_PATTERN =
  /(?:esbuild\.exe|@esbuild[\\/]win32-[a-z0-9_-]+)/i;

const EXECUTION_OP_PATTERN =
  /\b(?:spawn(?:sync)?|execfile(?:sync)?|exec(?:sync)?|createprocess|enoexec)\b/i;

// Structured Node.js fs syscalls (exact syscall field check).
const FILE_SYSCALL_PATTERN =
  /\b(?:unlink|rename|open|read|write|copyfile|stat|lstat|chmod|mkdir|rmdir|rm|scandir|utime|access)\b/i;

// File-system operations in log/error text; requires `, access` or `fs.access`
// so Windows permission prose such as "Access is denied" is not treated as fs.access.
const FILE_OPERATION_TEXT_PATTERN =
  /(?:\b(?:unlink|rename|open|read|write|copyfile|stat|lstat|chmod|mkdir|rmdir|rm|scandir|utime)\b|(?:,\s*|\bfs\.)access\b)/i;

// Exclude "Windows Defender Application Control" (WDAC), which is an execution policy.
const ANTIVIRUS_PATTERN =
  /(?:contains a virus or potentially unwanted|antivirus|windows defender(?!\s+application\s+control)|microsoft defender\s+antivirus|error\s*225\b|\b0x800700e1\b)/i;

const EXPLICIT_POLICY_PATTERN =
  /(?:blocked by group policy|blocked by your organization|windows defender application control|\bwdac\b|\bapplocker\b|application control(?:\s+policy)?|security policy|not allowed to run|error\s*(?:1260|4551)\b|\b0x(?:800704ec|800711c7|c0000428)\b)/i;

const PERMISSION_ERROR_PATTERN =
  /(?:\bEPERM\b|\bEACCES\b|\berrno\s*[:-]?\s*(?:-4048|-4092)\b)/i;

const WINDOWS_POLICY_ERRNOS = new Set([-4048, -4092]);

const KIND_PRIORITY: Record<EsbuildWindowsExecutionBlockKind, number> = {
  'execution-permission': 1,
  policy: 2,
  antivirus: 3,
};

function mergeKind(
  current: EsbuildWindowsExecutionBlockKind | undefined,
  candidate: EsbuildWindowsExecutionBlockKind | undefined
): EsbuildWindowsExecutionBlockKind | undefined {
  if (!candidate) return current;
  if (!current) return candidate;
  return KIND_PRIORITY[candidate] > KIND_PRIORITY[current]
    ? candidate
    : current;
}

function isFileOperation(text: string, syscall?: string): boolean {
  if (syscall && FILE_SYSCALL_PATTERN.test(syscall)) {
    return true;
  }
  return FILE_OPERATION_TEXT_PATTERN.test(text);
}

function classifyUnit(
  text: string,
  syscall?: string
): EsbuildWindowsExecutionBlockKind | undefined {
  if (!ESBUILD_REFERENCE_PATTERN.test(text) || isFileOperation(text, syscall)) {
    return undefined;
  }
  if (ANTIVIRUS_PATTERN.test(text)) {
    return 'antivirus';
  }
  if (EXPLICIT_POLICY_PATTERN.test(text)) {
    return 'policy';
  }
  if (EXECUTION_OP_PATTERN.test(text) && PERMISSION_ERROR_PATTERN.test(text)) {
    return 'execution-permission';
  }
  return undefined;
}

function classifyText(
  text: string
): EsbuildWindowsExecutionBlockKind | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let best: EsbuildWindowsExecutionBlockKind | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    best = mergeKind(best, classifyUnit(line));

    // Handle 2-line Windows stderr where an execution failure line naming
    // esbuild.exe is immediately followed by an explicit OS policy or AV line.
    if (
      i + 1 < lines.length &&
      ESBUILD_REFERENCE_PATTERN.test(line) &&
      EXECUTION_OP_PATTERN.test(line) &&
      !isFileOperation(line)
    ) {
      const nextLine = lines[i + 1]!;
      if (!isFileOperation(nextLine)) {
        if (ANTIVIRUS_PATTERN.test(nextLine)) {
          best = mergeKind(best, 'antivirus');
        } else if (EXPLICIT_POLICY_PATTERN.test(nextLine)) {
          best = mergeKind(best, 'policy');
        }
      }
    }
  }

  return best;
}

function classifyInput(
  input: unknown,
  visited: Set<unknown>
): EsbuildWindowsExecutionBlockKind | undefined {
  if (typeof input === 'string') {
    return classifyText(input);
  }
  if (input === null || typeof input !== 'object' || visited.has(input)) {
    return undefined;
  }
  visited.add(input);

  const record = input as Record<string, unknown>;
  let best: EsbuildWindowsExecutionBlockKind | undefined;

  const message =
    typeof record['message'] === 'string' ? record['message'] : '';
  const code = typeof record['code'] === 'string' ? record['code'] : '';
  const path = typeof record['path'] === 'string' ? record['path'] : '';
  const syscall =
    typeof record['syscall'] === 'string' ? record['syscall'] : '';
  const errno =
    typeof record['errno'] === 'number' &&
    WINDOWS_POLICY_ERRNOS.has(record['errno'])
      ? `errno ${record['errno']}`
      : '';

  const structuredText = [message, code, path, syscall, errno]
    .filter(Boolean)
    .join(' ');

  if (structuredText) {
    best = mergeKind(best, classifyUnit(structuredText, syscall));
  }

  if (typeof record['stderr'] === 'string') {
    best = mergeKind(best, classifyText(record['stderr']));
  }

  if (record['cause'] !== undefined) {
    best = mergeKind(best, classifyInput(record['cause'], visited));
  }

  return best;
}

function getStandardEsbuildWindowsPath(arch: string = process.arch): string {
  const archSegment = arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
  return `node_modules\\@esbuild\\${archSegment}\\esbuild.exe`;
}

/**
 * Classify a Windows `esbuild.exe` execution failure.
 * Returns `undefined` on non-Windows platforms, for file operations, and for
 * unrelated errors.
 */
export function classifyEsbuildWindowsExecutionBlock(
  input: unknown,
  platform: NodeJS.Platform = process.platform
): EsbuildWindowsExecutionBlockKind | undefined {
  if (platform !== 'win32') {
    return undefined;
  }
  return classifyInput(input, new Set());
}

/**
 * Format defensive, policy-compliant guidance tailored to the classified
 * Windows `esbuild.exe` execution failure kind.
 */
export function formatEsbuildWindowsExecutionHint(
  kind: EsbuildWindowsExecutionBlockKind,
  arch: string = process.arch
): string {
  if (kind === 'antivirus') {
    return (
      'esbuild.exe was flagged by Windows Defender or antivirus software.\n' +
      'Do not attempt to bypass security software. Verify the package integrity and contact your IT or security administrator to review this detection.'
    );
  }

  if (kind === 'policy') {
    return (
      'esbuild.exe appears to have been blocked by a Windows execution policy (such as AppLocker, WDAC, or Group Policy).\n' +
      'Contact your IT or security administrator to request an approved exception for esbuild.exe, or develop in an organization-approved WSL environment.'
    );
  }

  const defaultPath = getStandardEsbuildWindowsPath(arch);
  return (
    'esbuild.exe failed to execute with a permission error (EPERM/EACCES).\n' +
    'On Windows, this can be caused by Mark-of-the-Web, local permissions, or an organizational execution policy (AppLocker/WDAC).\n' +
    `If Windows Mark-of-the-Web blocked a locally downloaded binary, you can inspect or unblock it in PowerShell (for example, Unblock-File -Path '${defaultPath}').\n` +
    'If your organization enforces AppLocker or Windows Defender Application Control (WDAC), Unblock-File will not override that policy; contact your IT or security administrator for an approved exception, or develop in an approved WSL environment.'
  );
}

/**
 * Classify `input` and return tailored Windows `esbuild.exe` execution
 * guidance, or `undefined` when no execution block is detected.
 */
export function getEsbuildWindowsExecutionHint(
  input: unknown,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | undefined {
  const kind = classifyEsbuildWindowsExecutionBlock(input, platform);
  return kind ? formatEsbuildWindowsExecutionHint(kind, arch) : undefined;
}
