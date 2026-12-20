/**
 * `source:` block of `rayfin.yml` — where the app's source code lives.
 *
 * `onelake` (the default) stores a source snapshot next to the deployed app
 * on every `rayfin up`. `github` means a GitHub repository is the source of
 * truth and `rayfin up` only records which commit it deployed.
 */

export type SourceProvider = 'onelake' | 'github';

export interface SourceGitHubConfig {
  /** `owner/name` of the GitHub repository. */
  repo: string;
  /** Branch that holds the deployable code. Defaults to `main`. */
  branch?: string;
  /** Subdirectory of the repository that holds the project root. */
  path?: string;
  /** Block `rayfin up` when the working tree is dirty or unpushed. */
  requireClean?: boolean;
}

export interface SourceConfig {
  provider?: SourceProvider;
  github?: SourceGitHubConfig;
}

export interface ResolvedGitHubSource {
  owner: string;
  repo: string;
  branch: string;
  path?: string;
  requireClean: boolean;
}

export type ResolvedSourceConfig =
  | { provider: 'onelake'; declared: boolean }
  | { provider: 'github'; declared: true; github: ResolvedGitHubSource };

export interface SourceConfigValidationError {
  field: string;
  message: string;
}

export const DEFAULT_SOURCE_BRANCH = 'main';

const REPO_SEGMENT = /^[A-Za-z0-9._-]{1,100}$/;

export function isValidGitHubRepo(value: string): boolean {
  const parts = value.split('/');
  return (
    parts.length === 2 &&
    parts.every((p) => REPO_SEGMENT.test(p) && p !== '.' && p !== '..')
  );
}

/** Conservative subset of git's ref-name rules. */
export function isValidGitBranch(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (value.startsWith('/') || value.endsWith('/') || value.endsWith('.')) {
    return false;
  }
  if (value.startsWith('-') || value.endsWith('.lock')) return false;
  if (value.includes('..') || value.includes('//') || value.includes('@{')) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x20~^:?*[\\\x7f]/.test(value);
}

export function isValidSourcePath(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  if (value.startsWith('/') || value.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split(/[\\/]/);
  return !segments.some((s) => s === '..');
}

/** Normalize `a/b/` and `./a` to `a/b` / `a`; empty or `.` means repo root. */
export function normalizeSourcePath(
  value: string | undefined
): string | undefined {
  if (value === undefined) return undefined;
  const segments = value
    .split(/[\\/]/)
    .filter((s) => s.length > 0 && s !== '.');
  return segments.length === 0 ? undefined : segments.join('/');
}

/**
 * Validate a raw `source:` block. Returns an empty list when the block is
 * absent or well-formed.
 */
export function validateSourceConfig(
  raw: unknown
): SourceConfigValidationError[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return [{ field: 'source', message: 'must be an object' }];
  }
  const errors: SourceConfigValidationError[] = [];
  const block = raw as Record<string, unknown>;
  const provider = block.provider;
  if (
    provider !== undefined &&
    provider !== 'onelake' &&
    provider !== 'github'
  ) {
    errors.push({
      field: 'source.provider',
      message: "must be 'github' or 'onelake'",
    });
  }
  const github = block.github;
  const effective =
    provider ??
    (github !== undefined && github !== null ? 'github' : 'onelake');
  if (effective === 'github') {
    if (github === undefined || github === null) {
      errors.push({
        field: 'source.github',
        message: "is required when provider is 'github'",
      });
      return errors;
    }
    if (typeof github !== 'object' || Array.isArray(github)) {
      errors.push({ field: 'source.github', message: 'must be an object' });
      return errors;
    }
    const gh = github as Record<string, unknown>;
    if (typeof gh.repo !== 'string' || !isValidGitHubRepo(gh.repo)) {
      errors.push({
        field: 'source.github.repo',
        message: "must be '<owner>/<name>'",
      });
    }
    if (
      gh.branch !== undefined &&
      (typeof gh.branch !== 'string' || !isValidGitBranch(gh.branch))
    ) {
      errors.push({
        field: 'source.github.branch',
        message: 'must be a valid git branch name',
      });
    }
    if (
      gh.path !== undefined &&
      (typeof gh.path !== 'string' || !isValidSourcePath(gh.path))
    ) {
      errors.push({
        field: 'source.github.path',
        message: "must be a relative path without '..'",
      });
    }
    if (gh.requireClean !== undefined && typeof gh.requireClean !== 'boolean') {
      errors.push({
        field: 'source.github.requireClean',
        message: 'must be true or false',
      });
    }
  }
  return errors;
}

/**
 * Resolve the effective source configuration. A `github` block with no
 * explicit `provider` implies `provider: github`. Callers should run
 * {@link validateSourceConfig} first; invalid input throws.
 */
export function resolveSourceConfig(
  source: SourceConfig | undefined | null
): ResolvedSourceConfig {
  const errors = validateSourceConfig(source);
  if (errors.length > 0) {
    throw new Error(
      `Invalid source block in rayfin.yml: ${errors
        .map((e) => `${e.field} ${e.message}`)
        .join('; ')}`
    );
  }
  if (!source) return { provider: 'onelake', declared: false };
  const provider = source.provider ?? (source.github ? 'github' : 'onelake');
  if (provider === 'onelake' || !source.github) {
    return { provider: 'onelake', declared: true };
  }
  const [owner, repo] = source.github.repo.split('/') as [string, string];
  const path = normalizeSourcePath(source.github.path);
  return {
    provider: 'github',
    declared: true,
    github: {
      owner,
      repo,
      branch: source.github.branch ?? DEFAULT_SOURCE_BRANCH,
      ...(path ? { path } : {}),
      requireClean: source.github.requireClean ?? false,
    },
  };
}
