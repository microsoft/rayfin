/**
 * Thin, injectable wrapper over the `git` and `gh` executables so source
 * workflows can be unit-tested without a real repository or network.
 */
import { spawnSafe } from './platform-utils.js';

export interface CommandResult {
  /** Exit code; `127` when the executable could not be started. */
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: 'git' | 'gh',
  args: readonly string[],
  options: { cwd: string }
) => Promise<CommandResult>;

/** Default runner: spawns the executable and buffers its output. */
export const runCommand: CommandRunner = (command, args, { cwd }) =>
  new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const settle = (result: CommandResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };
    try {
      const child = spawnSafe(command, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
      child.on('error', (error) =>
        settle({ code: 127, stdout, stderr: stderr || error.message })
      );
      child.on('close', (code) => settle({ code: code ?? 1, stdout, stderr }));
    } catch (error) {
      settle({
        code: 127,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
  });

/** Thrown when a git/gh command fails. */
export class GitCommandError extends Error {
  constructor(
    public readonly command: string,
    public readonly result: CommandResult
  ) {
    super(
      `${command} failed${result.stderr.trim() ? `: ${result.stderr.trim()}` : ` (exit ${result.code})`}`
    );
    this.name = 'GitCommandError';
  }
}

/** Status of the local branch relative to its upstream. */
export interface WorkingTreeStatus {
  /** Uncommitted (staged, unstaged or untracked) changes exist. */
  uncommitted: boolean;
  /** Commits exist that are not on the remote branch (or no upstream). */
  unpushed: boolean;
}

/** git/gh operations used by the source workflows. */
export class GitClient {
  constructor(
    private readonly cwd: string,
    private readonly run: CommandRunner = runCommand
  ) {}

  private async git(...args: string[]): Promise<CommandResult> {
    return this.run('git', args, { cwd: this.cwd });
  }

  private async gitOk(...args: string[]): Promise<string> {
    const result = await this.git(...args);
    if (result.code !== 0) {
      throw new GitCommandError(`git ${args[0] ?? ''}`.trim(), result);
    }
    return result.stdout.trim();
  }

  async isGitAvailable(): Promise<boolean> {
    return (await this.git('--version')).code === 0;
  }

  async isGhAvailable(): Promise<boolean> {
    return (await this.run('gh', ['--version'], { cwd: this.cwd })).code === 0;
  }

  /** True when `cwd` is inside a git work tree. */
  async isRepository(): Promise<boolean> {
    const result = await this.git('rev-parse', '--is-inside-work-tree');
    return result.code === 0 && result.stdout.trim() === 'true';
  }

  /** Absolute path of the work tree's top-level directory. */
  async topLevel(): Promise<string> {
    return this.gitOk('rev-parse', '--show-toplevel');
  }

  /** Full sha of `HEAD`, or `undefined` before the first commit. */
  async headCommit(): Promise<string | undefined> {
    const result = await this.git('rev-parse', '--verify', '--quiet', 'HEAD');
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  async currentBranch(): Promise<string | undefined> {
    const result = await this.git('symbolic-ref', '--quiet', '--short', 'HEAD');
    return result.code === 0 ? result.stdout.trim() || undefined : undefined;
  }

  async fetch(remote = 'origin', branch?: string): Promise<void> {
    await this.gitOk('fetch', '--quiet', remote, ...(branch ? [branch] : []));
  }

  /** True when `commit` exists locally. */
  async hasCommit(commit: string): Promise<boolean> {
    const result = await this.git('cat-file', '-e', `${commit}^{commit}`);
    return result.code === 0;
  }

  /** True when `ancestor` is reachable from `descendant`. */
  async isAncestor(ancestor: string, descendant = 'HEAD'): Promise<boolean> {
    const result = await this.git(
      'merge-base',
      '--is-ancestor',
      ancestor,
      descendant
    );
    if (result.code === 0) return true;
    if (result.code === 1) return false;
    throw new GitCommandError('git merge-base', result);
  }

  /** Uncommitted and unpushed changes relative to `remote/branch`. */
  async status(remote = 'origin', branch?: string): Promise<WorkingTreeStatus> {
    const porcelain = await this.gitOk('status', '--porcelain');
    const upstream = branch ? `${remote}/${branch}` : '@{upstream}';
    const ahead = await this.git('rev-list', '--count', `${upstream}..HEAD`);
    const unpushed =
      ahead.code !== 0 || Number.parseInt(ahead.stdout.trim(), 10) > 0;
    return { uncommitted: porcelain.length > 0, unpushed };
  }

  async init(branch: string): Promise<void> {
    await this.gitOk('init', '--quiet', '--initial-branch', branch);
  }

  /** Stage every change under `cwd` (not the whole repository). */
  async addAll(): Promise<void> {
    await this.gitOk('add', '--all', '--', '.');
  }

  /** Stop tracking path (relative to cwd) without deleting it. */
  async untrack(path: string): Promise<void> {
    await this.gitOk(
      'rm',
      '-r',
      '--cached',
      '--quiet',
      '--ignore-unmatch',
      '--',
      path
    );
  }

  /** Commit staged changes; returns `false` when there was nothing to commit. */
  async commit(message: string): Promise<boolean> {
    const staged = await this.git('diff', '--cached', '--quiet');
    if (staged.code === 0 && (await this.headCommit())) return false;
    await this.gitOk('commit', '--quiet', '-m', message);
    return true;
  }

  async getRemoteUrl(remote = 'origin'): Promise<string | undefined> {
    const result = await this.git('remote', 'get-url', remote);
    return result.code === 0 ? result.stdout.trim() || undefined : undefined;
  }

  async setRemote(url: string, remote = 'origin'): Promise<void> {
    const existing = await this.getRemoteUrl(remote);
    if (existing === undefined) {
      await this.gitOk('remote', 'add', remote, url);
    } else if (existing !== url) {
      await this.gitOk('remote', 'set-url', remote, url);
    }
  }

  async push(branch: string, remote = 'origin'): Promise<void> {
    await this.gitOk(
      'push',
      '--quiet',
      '--set-upstream',
      remote,
      `HEAD:${branch}`
    );
  }

  async clone(
    url: string,
    directory: string,
    branch: string
  ): Promise<CommandResult> {
    return this.git('clone', '--quiet', '--branch', branch, url, directory);
  }

  /** `gh repo create`; returns the raw result so callers can explain failures. */
  async createGitHubRepo(
    repo: string,
    visibility: 'private' | 'public'
  ): Promise<CommandResult> {
    return this.run('gh', ['repo', 'create', repo, `--${visibility}`], {
      cwd: this.cwd,
    });
  }
}

/** HTTPS clone URL for `owner/repo`. */
export function gitHubCloneUrl(owner: string, repo: string): string {
  return `https://github.com/${owner}/${repo}.git`;
}

/** True when a clone/fetch failure looks like missing access or a missing repo. */
export function isAccessFailure(result: CommandResult): boolean {
  return /not found|could not read|authentication|permission denied|403|404|access denied|terminal prompts disabled/i.test(
    result.stderr
  );
}
