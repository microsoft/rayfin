/**
 * App source storage: package a project's source for upload with a static
 * deploy, and download/extract it again for `rayfin pull`.
 *
 * The packager honors the project's root and nested `.gitignore` files and
 * always drops dependencies, VCS metadata and local secrets regardless of
 * what `.gitignore` says. Extraction validates every entry before writing
 * anything, so a malicious archive cannot escape the target directory.
 */
import { existsSync } from 'fs';
import { lstat, mkdir, readFile, readdir, writeFile } from 'fs/promises';
import { isAbsolute, join, posix, relative, resolve, sep } from 'path';
import { PassThrough } from 'stream';

import type { Diagnostics } from '@microsoft/rayfin-tools-common/_internal/adapters';
import type {
  AppSourceUploadOutcome,
  UploadAppSourceRequest,
} from '@microsoft/rayfin-tools-common/_internal/services/static-hosting';
import archiver from 'archiver';
import ignore, { type Ignore } from 'ignore';
import yauzl from 'yauzl';

import { MONIKER_HEADER } from '../config/constants.js';

import { fabricFetch, throwIfNotOk } from './http-client.js';

/** Largest source archive the service accepts. */
export const MAX_SOURCE_ZIP_BYTES = 100 * 1024 * 1024;

/** Upper bound on total uncompressed bytes written by {@link extractZipSafely}. */
export const MAX_SOURCE_EXTRACT_BYTES = 1024 * 1024 * 1024;

/** Environment variable that disables source upload when set to `1`/`true`. */
export const SKIP_SOURCE_UPLOAD_ENV = 'RAYFIN_SKIP_SOURCE_UPLOAD';

/**
 * Paths never stored, whatever the project's `.gitignore` says: installed
 * dependencies, VCS metadata, local secrets and CLI-managed per-machine state.
 * Template-style env files stay so collaborators know which values to set.
 */
export const ALWAYS_EXCLUDED_SOURCE_PATTERNS: readonly string[] = [
  'node_modules/',
  '.git',
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '*.local',
  'rayfin/.deployments.json',
  'rayfin/.temp/',
  'rayfin/.*.tmp',
  'rayfin.config.json',
  'local.settings.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
];

interface GitignoreLayer {
  /** Directory of the `.gitignore`, POSIX, relative to the root (`''` = root). */
  base: string;
  ig: Ignore;
}

function isIgnoredByLayers(
  layers: readonly GitignoreLayer[],
  relPath: string,
  isDir: boolean
): boolean {
  let ignored = false;
  // Deeper `.gitignore` files take precedence, so evaluate root → leaf and let
  // each layer that has an opinion override the previous verdict.
  for (const layer of layers) {
    const local = layer.base ? relPath.slice(layer.base.length + 1) : relPath;
    const result = layer.ig.test(isDir ? `${local}/` : local);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * List the files that make up a project's source, as sorted POSIX paths
 * relative to `root`. Symbolic links are skipped, never followed. A directory
 * excluded by `.gitignore` is not descended into, matching git.
 */
export async function collectSourceFiles(root: string): Promise<string[]> {
  const forced = ignore().add([...ALWAYS_EXCLUDED_SOURCE_PATTERNS]);
  const files: string[] = [];

  const walk = async (
    absDir: string,
    relDir: string,
    parentLayers: readonly GitignoreLayer[]
  ): Promise<void> => {
    let layers = parentLayers;
    const gitignorePath = join(absDir, '.gitignore');
    if (existsSync(gitignorePath)) {
      try {
        const content = await readFile(gitignorePath, 'utf8');
        layers = [...parentLayers, { base: relDir, ig: ignore().add(content) }];
      } catch {
        // An unreadable .gitignore contributes no rules.
      }
    }

    const entries = await readdir(absDir);
    entries.sort();
    for (const name of entries) {
      const abs = join(absDir, name);
      const rel = relDir ? `${relDir}/${name}` : name;
      const stats = await lstat(abs);
      if (stats.isSymbolicLink()) continue;
      const isDir = stats.isDirectory();
      if (!isDir && !stats.isFile()) continue;
      if (forced.ignores(isDir ? `${rel}/` : rel)) continue;
      if (isIgnoredByLayers(layers, rel, isDir)) continue;
      if (isDir) {
        await walk(abs, rel, layers);
      } else {
        files.push(rel);
      }
    }
  };

  await walk(resolve(root), '', []);
  return files.sort();
}

/** Result of {@link packageAppSource}. */
export type PackageAppSourceResult =
  | { status: 'packaged'; zip: Buffer; fileCount: number }
  | { status: 'empty' }
  | { status: 'too-large'; sizeBytes: number; limitBytes: number };

/**
 * Zip a project's source (see {@link collectSourceFiles}) in a deterministic
 * order. Stops early and reports `too-large` once the archive passes
 * `maxBytes`.
 */
export async function packageAppSource(
  root: string,
  options: { maxBytes?: number } = {}
): Promise<PackageAppSourceResult> {
  const maxBytes = options.maxBytes ?? MAX_SOURCE_ZIP_BYTES;
  const absRoot = resolve(root);
  const files = await collectSourceFiles(absRoot);
  if (files.length === 0) return { status: 'empty' };

  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const stream = new PassThrough();
    const archive = archiver('zip', { zlib: { level: 9 } });

    const settle = (result: PackageAppSourceResult): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    stream.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.byteLength;
      if (size > maxBytes) {
        settle({ status: 'too-large', sizeBytes: size, limitBytes: maxBytes });
        archive.abort();
        stream.destroy();
        return;
      }
      chunks.push(chunk);
    });
    stream.on('finish', () =>
      settle({
        status: 'packaged',
        zip: Buffer.concat(chunks),
        fileCount: files.length,
      })
    );
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    stream.on('error', fail);
    archive.on('error', fail);

    archive.pipe(stream);
    for (const rel of files) {
      archive.file(join(absRoot, ...rel.split('/')), { name: rel });
    }
    void archive.finalize().catch(fail);
  });
}

/** True when {@link SKIP_SOURCE_UPLOAD_ENV} opts out of source upload. */
export function isSourceUploadDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const value = env[SKIP_SOURCE_UPLOAD_ENV]?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function sourceUrl(itemEndpoint: string): string {
  return `${itemEndpoint.replace(/\/+$/, '')}/__private/source`;
}

/** Thrown by source transfer when the service reports a known condition. */
export class AppSourceHttpError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number
  ) {
    super(message);
    this.name = 'AppSourceHttpError';
  }
}

/**
 * Package `projectRoot` and store it with the item. Never rejects: every
 * problem is reported through the returned outcome so a successful deploy is
 * never failed by source storage.
 */
export async function uploadAppSource(
  request: UploadAppSourceRequest,
  options: { diagnostics?: Diagnostics; maxBytes?: number } = {}
): Promise<AppSourceUploadOutcome> {
  try {
    const pkg = await packageAppSource(request.projectRoot, {
      maxBytes: options.maxBytes,
    });
    if (pkg.status === 'empty') return { status: 'skipped', reason: 'empty' };
    if (pkg.status === 'too-large') {
      return {
        status: 'skipped',
        reason: 'too-large',
        sizeBytes: pkg.sizeBytes,
        limitBytes: pkg.limitBytes,
      };
    }

    // The service rejects ids outside this shape; the link is optional.
    const query =
      request.deploymentId && DEPLOYMENT_ID_PATTERN.test(request.deploymentId)
        ? `?deploymentId=${encodeURIComponent(request.deploymentId)}`
        : '';
    const body = new Uint8Array(pkg.zip);
    const resp = await fabricFetch(
      `${sourceUrl(request.itemEndpoint)}${query}`,
      {
        method: 'POST',
        headers: {
          Authorization: request.authorizationHeader,
          'Content-Type': 'application/zip',
          'Content-Length': String(body.byteLength),
          [MONIKER_HEADER]: request.itemId,
        },
        body,
      },
      options.diagnostics
    );
    if (resp.status === 404) {
      await resp.text().catch(() => undefined);
      return { status: 'skipped', reason: 'not-enabled' };
    }
    if (resp.status === 413) {
      await resp.text().catch(() => undefined);
      return {
        status: 'skipped',
        reason: 'too-large',
        sizeBytes: body.byteLength,
        limitBytes: options.maxBytes ?? MAX_SOURCE_ZIP_BYTES,
      };
    }
    const text = await throwIfNotOk(resp, 'Source upload failed');
    let sha256: string | undefined;
    try {
      const parsed = JSON.parse(text) as { sha256?: unknown };
      if (typeof parsed.sha256 === 'string') sha256 = parsed.sha256;
    } catch {
      // The upload succeeded; a non-JSON body only loses the hash.
    }
    return {
      status: 'uploaded',
      fileCount: pkg.fileCount,
      sizeBytes: body.byteLength,
      ...(sha256 ? { sha256 } : {}),
    };
  } catch (error) {
    return {
      status: 'failed',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Downloaded source archive and its server metadata. */
export interface DownloadedAppSource {
  zip: Buffer;
  sha256?: string;
  deploymentId?: string;
  uploadedAt?: string;
}

/**
 * Download the stored source archive for an item.
 *
 * @throws `AppSourceHttpError` with status 404 when nothing is stored and 403
 *   when the caller lacks Write access; other failures throw `HttpError`.
 */
export async function downloadAppSource(
  request: Omit<UploadAppSourceRequest, 'projectRoot' | 'deploymentId'>,
  options: { diagnostics?: Diagnostics } = {}
): Promise<DownloadedAppSource> {
  const resp = await fabricFetch(
    sourceUrl(request.itemEndpoint),
    {
      method: 'GET',
      headers: {
        Authorization: request.authorizationHeader,
        Accept: 'application/zip',
        [MONIKER_HEADER]: request.itemId,
      },
    },
    options.diagnostics
  );
  if (resp.status === 404) {
    await resp.text().catch(() => undefined);
    throw new AppSourceHttpError('No source is stored for this app yet.', 404);
  }
  if (resp.status === 403) {
    await resp.text().catch(() => undefined);
    throw new AppSourceHttpError(
      'You need Write access to this app to pull its source.',
      403
    );
  }
  if (!resp.ok) {
    await throwIfNotOk(resp, 'Source download failed');
  }
  const zip = Buffer.from(await resp.arrayBuffer());
  const header = (name: string): string | undefined =>
    resp.headers.get(name) ?? undefined;
  return {
    zip,
    sha256: header('X-Rayfin-Source-Sha256'),
    deploymentId: header('X-Rayfin-Source-Deployment-Id'),
    uploadedAt: header('X-Rayfin-Source-Uploaded-At'),
  };
}

/** Thrown by {@link extractZipSafely} for an archive it refuses to extract. */
export class UnsafeArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeArchiveError';
  }
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/**
 * Reason an archive entry name is unsafe to extract, or `undefined` when it
 * is safe. Rejects absolute paths, drive letters, backslashes and `..`
 * segments.
 */
export function unsafeEntryReason(name: string): string | undefined {
  if (name.length === 0) return 'empty entry name';
  if (name.includes('\0')) return 'NUL byte in entry name';
  if (name.includes('\\')) return 'backslash in entry name';
  if (name.startsWith('/')) return 'absolute path';
  if (/^[a-zA-Z]:/.test(name)) return 'drive-letter path';
  if (name.includes(':')) return 'colon in entry name';
  if (name.split('/').some((segment) => segment === '..')) {
    return 'parent-directory segment';
  }
  return undefined;
}

function openZip(buffer: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolvePromise, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, autoClose: false, decodeStrings: true },
      (error, zip) => (error || !zip ? reject(error) : resolvePromise(zip))
    );
  });
}

function readAllEntries(zip: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolvePromise, reject) => {
    const entries: yauzl.Entry[] = [];
    zip.on('entry', (entry: yauzl.Entry) => {
      entries.push(entry);
      zip.readEntry();
    });
    zip.on('end', () => resolvePromise(entries));
    zip.on('error', reject);
    zip.readEntry();
  });
}

function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(error);
        return;
      }
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('end', () => resolvePromise(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
  });
}

/**
 * Extract a zip into `targetDir`, refusing the whole archive if any entry is
 * unsafe (path traversal, absolute or drive-letter path, symbolic link) or
 * the total uncompressed size exceeds `maxBytes`. Nothing is written until
 * every entry has been validated.
 *
 * @returns The extracted file paths, POSIX and relative to `targetDir`.
 */
export async function extractZipSafely(
  buffer: Buffer,
  targetDir: string,
  options: { maxBytes?: number } = {}
): Promise<string[]> {
  const maxBytes = options.maxBytes ?? MAX_SOURCE_EXTRACT_BYTES;
  const root = resolve(targetDir);
  let zip: yauzl.ZipFile;
  try {
    zip = await openZip(buffer);
  } catch (error) {
    throw new UnsafeArchiveError(
      `The source archive is not a valid zip: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  try {
    let entries: yauzl.Entry[];
    try {
      entries = await readAllEntries(zip);
    } catch (error) {
      throw new UnsafeArchiveError(
        `The source archive was rejected: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    let total = 0;
    for (const entry of entries) {
      const name = entry.fileName;
      const reason = unsafeEntryReason(name);
      if (reason) {
        throw new UnsafeArchiveError(
          `The source archive contains an unsafe entry (${reason}): ${name}`
        );
      }
      const mode = (entry.externalFileAttributes >>> 16) & S_IFMT;
      if (mode === S_IFLNK) {
        throw new UnsafeArchiveError(
          `The source archive contains a symbolic link: ${name}`
        );
      }
      const dest = resolve(root, ...name.split('/').filter(Boolean));
      const rel = relative(root, dest);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new UnsafeArchiveError(
          `The source archive contains an entry outside the target directory: ${name}`
        );
      }
      total += entry.uncompressedSize;
      if (total > maxBytes) {
        throw new UnsafeArchiveError(
          'The source archive expands beyond the allowed size.'
        );
      }
    }

    const written: string[] = [];
    for (const entry of entries) {
      const segments = entry.fileName.split('/').filter(Boolean);
      if (segments.length === 0) continue;
      const dest = resolve(root, ...segments);
      if (entry.fileName.endsWith('/')) {
        await mkdir(dest, { recursive: true });
        continue;
      }
      // An existing symlink on the destination path would redirect the write
      // outside the target; refuse rather than follow it.
      for (let i = 1; i <= segments.length; i++) {
        const existing = await lstat(
          resolve(root, ...segments.slice(0, i))
        ).catch(() => undefined);
        if (!existing) break;
        if (existing.isSymbolicLink()) {
          throw new UnsafeArchiveError(
            `Refusing to write through a symbolic link: ${posix.join(...segments.slice(0, i))}`
          );
        }
      }
      await mkdir(resolve(dest, '..'), { recursive: true });
      await writeFile(dest, await readEntry(zip, entry));
      written.push(posix.join(...segments));
    }
    return written;
  } finally {
    zip.close();
  }
}

/**
 * True when `dir` exists and contains anything other than entries that do
 * not affect a pull (`.git` and OS metadata files).
 */
export async function isNonEmptyDirectory(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  const entries = await readdir(dir);
  return entries.some(
    (name) => name !== '.git' && name !== '.DS_Store' && name !== 'Thumbs.db'
  );
}
