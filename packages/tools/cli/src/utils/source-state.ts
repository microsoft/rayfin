/**
 * Local app-source state under `rayfin/.source/`: which stored revision the
 * project was last synced with (`state.json`), the archive of that revision
 * (`base.zip`, the merge base for `rayfin pull`) and pre-pull backups.
 *
 * The folder is never packaged (see `ALWAYS_EXCLUDED_SOURCE_PATTERNS`).
 */
import { createHash } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, readFile, rm, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { PassThrough } from 'stream';

import archiver from 'archiver';

import { collectSourceFiles, readZipFiles } from './app-source.js';

export const SOURCE_STATE_DIR = join('rayfin', '.source');

export interface SourceState {
  itemId: string;
  workspaceId?: string;
  provider: 'onelake' | 'github';
  revision: number;
  sha256?: string;
  syncedAt: string;
}

export function sourceStateDir(projectRoot: string): string {
  return resolve(projectRoot, SOURCE_STATE_DIR);
}

/**
 * Create the state folder with a .gitignore of *, so git never tracks
 * sync state, even in a repository the user creates later.
 */
async function ensureStateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const ignore = join(dir, '.gitignore');
  if (!existsSync(ignore)) {
    await writeFile(ignore, '# Rayfin sync state; never commit.\n*\n');
  }
}

function statePath(projectRoot: string): string {
  return join(sourceStateDir(projectRoot), 'state.json');
}

export function baseZipPath(projectRoot: string): string {
  return join(sourceStateDir(projectRoot), 'base.zip');
}

/** Read `state.json`; `undefined` when missing or unreadable. */
export async function readSourceState(
  projectRoot: string
): Promise<SourceState | undefined> {
  try {
    const raw = JSON.parse(await readFile(statePath(projectRoot), 'utf8')) as
      Partial<SourceState> | undefined;
    if (
      !raw ||
      typeof raw.itemId !== 'string' ||
      typeof raw.revision !== 'number' ||
      !Number.isInteger(raw.revision)
    ) {
      return undefined;
    }
    return {
      itemId: raw.itemId,
      ...(typeof raw.workspaceId === 'string'
        ? { workspaceId: raw.workspaceId }
        : {}),
      provider: raw.provider === 'github' ? 'github' : 'onelake',
      revision: raw.revision,
      ...(typeof raw.sha256 === 'string' ? { sha256: raw.sha256 } : {}),
      syncedAt: typeof raw.syncedAt === 'string' ? raw.syncedAt : '',
    };
  } catch {
    return undefined;
  }
}

/**
 * Write `state.json` and, when given, `base.zip`. Passing `baseZip: null`
 * removes the base (GitHub mode keeps none).
 */
export async function writeSourceState(
  projectRoot: string,
  state: Omit<SourceState, 'syncedAt'> & { syncedAt?: string },
  baseZip?: Buffer | null
): Promise<void> {
  await ensureStateDir(sourceStateDir(projectRoot));
  const record: SourceState = {
    ...state,
    syncedAt: state.syncedAt ?? new Date().toISOString(),
  };
  if (baseZip) {
    await writeFile(baseZipPath(projectRoot), baseZip);
  } else if (baseZip === null) {
    await unlink(baseZipPath(projectRoot)).catch(() => undefined);
  }
  await writeFile(
    statePath(projectRoot),
    `${JSON.stringify(record, null, 2)}\n`
  );
}

/** Delete all local source state. */
export async function clearSourceState(projectRoot: string): Promise<void> {
  await rm(sourceStateDir(projectRoot), { recursive: true, force: true });
}

/** Files of the recorded merge base, or `undefined` when there is none. */
export async function readBaseFiles(
  projectRoot: string
): Promise<Map<string, Buffer> | undefined> {
  const path = baseZipPath(projectRoot);
  if (!existsSync(path)) return undefined;
  try {
    return await readZipFiles(await readFile(path));
  } catch {
    return undefined;
  }
}

/** Current project source files (packaging rules applied), keyed by path. */
export async function readLocalFiles(
  projectRoot: string
): Promise<Map<string, Buffer>> {
  const root = resolve(projectRoot);
  const files = new Map<string, Buffer>();
  for (const rel of await collectSourceFiles(root)) {
    files.set(rel, await readFile(join(root, ...rel.split('/'))));
  }
  return files;
}

function digest(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

/** True when both maps hold the same paths with identical contents. */
export function sameFiles(
  a: ReadonlyMap<string, Buffer>,
  b: ReadonlyMap<string, Buffer>
): boolean {
  if (a.size !== b.size) return false;
  for (const [path, content] of a) {
    const other = b.get(path);
    if (!other || digest(content) !== digest(other)) return false;
  }
  return true;
}

/**
 * True when the project has no source changes since the recorded base. A
 * missing base counts as changed.
 */
export async function isLocalSourceClean(
  projectRoot: string
): Promise<boolean> {
  const base = await readBaseFiles(projectRoot);
  if (!base) return false;
  return sameFiles(base, await readLocalFiles(projectRoot));
}

/** Zip an in-memory file map deterministically. */
export async function zipFiles(
  files: ReadonlyMap<string, Buffer>
): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    const stream = new PassThrough();
    const archive = archiver('zip', { zlib: { level: 9 } });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('finish', () => resolvePromise(Buffer.concat(chunks)));
    stream.on('error', reject);
    archive.on('error', reject);
    archive.pipe(stream);
    for (const path of [...files.keys()].sort()) {
      archive.append(files.get(path)!, { name: path });
    }
    void archive.finalize().catch(reject);
  });
}

/**
 * Snapshot the current project source to `rayfin/.source/backups/<iso>.zip`
 * before a pull rewrites it.
 *
 * @returns The backup path.
 */
export async function writeSourceBackup(
  projectRoot: string,
  files?: ReadonlyMap<string, Buffer>,
  now: Date = new Date()
): Promise<string> {
  await ensureStateDir(sourceStateDir(projectRoot));
  const dir = join(sourceStateDir(projectRoot), 'backups');
  await mkdir(dir, { recursive: true });
  const name = `${now.toISOString().replace(/[:.]/g, '-')}.zip`;
  const path = join(dir, name);
  await writeFile(
    path,
    await zipFiles(files ?? (await readLocalFiles(projectRoot)))
  );
  return path;
}
