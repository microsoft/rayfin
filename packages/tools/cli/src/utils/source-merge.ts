/**
 * Three-way merge of project source trees for `rayfin pull`.
 *
 * `base` is the revision the project last synced with, `local` the files on
 * disk and `remote` the newly stored revision. Text files are merged line by
 * line (diff3); overlapping edits get git-style conflict markers. Binary
 * conflicts keep the local file and write the remote one next to it as
 * `<file>.remote`.
 */
import { diff3Merge } from 'node-diff3';

export type MergeConflictKind =
  'text' | 'binary' | 'deleted-locally' | 'deleted-remotely';

export interface MergeConflict {
  path: string;
  kind: MergeConflictKind;
  /** Extra file written for the Builder to compare (binary conflicts). */
  sidecar?: string;
}

export interface SourceMergeResult {
  /** Files to write (path → content). */
  writes: Map<string, Buffer>;
  /** Files to delete. */
  deletes: string[];
  conflicts: MergeConflict[];
  /** Paths updated from the remote without conflict. */
  updated: string[];
}

export const LOCAL_MARKER = '<<<<<<< local';
export const SEPARATOR_MARKER = '=======';
export const REMOTE_MARKER = '>>>>>>> remote';

function equal(a: Buffer | undefined, b: Buffer | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.equals(b);
}

/** Heuristic used by git: a NUL byte in the first 8000 bytes means binary. */
export function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  // Keep terminators on each line so CRLF files and a missing final newline
  // survive the merge unchanged.
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function ensureTrailingNewline(lines: string[]): string[] {
  const last = lines[lines.length - 1];
  if (last === undefined || last.endsWith('\n')) return lines;
  return [...lines.slice(0, -1), `${last}\n`];
}

/**
 * Line-based three-way merge of text contents.
 *
 * @returns The merged text and whether conflict markers were written.
 */
export function mergeText(
  local: string,
  base: string,
  remote: string
): { text: string; conflict: boolean } {
  const regions = diff3Merge(
    splitLines(local),
    splitLines(base),
    splitLines(remote),
    {
      excludeFalseConflicts: true,
    }
  );
  let conflict = false;
  const out: string[] = [];
  for (const region of regions) {
    if (region.ok) {
      out.push(...region.ok);
    } else if (region.conflict) {
      conflict = true;
      out.push(
        `${LOCAL_MARKER}\n`,
        ...ensureTrailingNewline(region.conflict.a),
        `${SEPARATOR_MARKER}\n`,
        ...ensureTrailingNewline(region.conflict.b),
        `${REMOTE_MARKER}\n`
      );
    }
  }
  return { text: out.join(''), conflict };
}

/**
 * Paths of text files that still hold the conflict markers written by
 * {@link mergeText}.
 */
export function findConflictMarkers(
  files: ReadonlyMap<string, Buffer>
): string[] {
  const found: string[] = [];
  for (const [path, content] of files) {
    if (isBinary(content)) continue;
    const lines = content.toString('utf8').split(/\r?\n/);
    if (lines.includes(LOCAL_MARKER) && lines.includes(REMOTE_MARKER)) {
      found.push(path);
    }
  }
  return found.sort();
}

/**
 * Merge `remote` into `local` relative to `base`. When `local` equals `base`
 * the result is a fast-forward: every remote change applies cleanly. Files
 * present only locally (never stored) are left alone.
 */
export function mergeSourceTrees(input: {
  base: ReadonlyMap<string, Buffer>;
  local: ReadonlyMap<string, Buffer>;
  remote: ReadonlyMap<string, Buffer>;
}): SourceMergeResult {
  const { base, local, remote } = input;
  const result: SourceMergeResult = {
    writes: new Map(),
    deletes: [],
    conflicts: [],
    updated: [],
  };
  const paths = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
  for (const path of [...paths].sort()) {
    const b = base.get(path);
    const l = local.get(path);
    const r = remote.get(path);

    if (equal(l, r)) continue;
    if (equal(r, b)) continue;
    if (equal(l, b)) {
      if (r === undefined) result.deletes.push(path);
      else result.writes.set(path, r);
      result.updated.push(path);
      continue;
    }

    // Both sides changed the file differently.
    if (l === undefined) {
      // Deleted here, edited there: restore their version so the edit is
      // not silently lost.
      result.writes.set(path, r!);
      result.conflicts.push({ path, kind: 'deleted-locally' });
      continue;
    }
    if (r === undefined) {
      result.conflicts.push({ path, kind: 'deleted-remotely' });
      continue;
    }
    if (isBinary(l) || isBinary(r) || (b !== undefined && isBinary(b))) {
      const sidecar = `${path}.remote`;
      result.writes.set(sidecar, r);
      result.conflicts.push({ path, kind: 'binary', sidecar });
      continue;
    }
    const merged = mergeText(
      l.toString('utf8'),
      (b ?? Buffer.alloc(0)).toString('utf8'),
      r.toString('utf8')
    );
    result.writes.set(path, Buffer.from(merged.text, 'utf8'));
    if (merged.conflict) result.conflicts.push({ path, kind: 'text' });
    else result.updated.push(path);
  }
  return result;
}
