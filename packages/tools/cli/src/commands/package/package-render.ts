import { join, relative } from 'path';

import type {
  PackageData,
  PackagedPart,
  Result,
} from '@microsoft/rayfin-tools-common/_internal/workflows';

import type { CommandOutput } from '../../adapters/command-output.js';
import { formatBytes } from '../../utils/format-utils.js';

/** Exit codes for `rayfin package`. @internal */
export const PACKAGE_EXIT_CODES = {
  SUCCESS: 0,
  ERROR: 1,
  CANCELLED: 2,
} as const;

/** Context the renderer needs beyond the workflow result. @internal */
export interface PackageRenderContext {
  /** Absolute output root the item folder was written under. */
  outDir: string;
  /** `true` in interactive mode, the only mode that may show emoji. */
  interactive: boolean;
  /** Working directory paths are shown relative to. */
  cwd: string;
}

const RECOVERY_HINTS: Record<string, string> = {
  'project-not-found':
    "Run 'rayfin package' from inside a Rayfin project, or run 'rayfin init' to create one.",
  'invalid-config':
    "Fix rayfin/rayfin.yml, then re-run. These are the same checks 'rayfin up' runs.",
  'invalid-item-name':
    'Pass a folder-safe name with --item-name, or fix `id` in rayfin/rayfin.yml.',
  'item-name-mismatch':
    'Pass --item-name with that name to update the existing item, or delete that folder to replace it.',
  'invalid-logical-id':
    'Pass a GUID with --logical-id, or omit it to keep the existing one.',
  'item-folder-conflict':
    'Choose a different --out folder or --item-name; the existing folder belongs to another Fabric item.',
  'static-build-failed':
    'Fix the static hosting build, or re-run with --skip-build to package the existing output.',
  'data-build-failed': 'Fix the data build or entity definitions, then re-run.',
  'connector-build-failed':
    "Fix the connector entity sources under rayfin/connectors/<name>/, then re-run. 'rayfin connector inspect' helps check the source.",
  'functions-build-failed':
    "Fix the functions build, then re-run. 'rayfin functions validate' reports deploy blockers.",
  'write-failed': 'Check that the --out folder is writable, then re-run.',
};

/** Render a package result and return the process exit code. @internal */
export function renderPackageResult(
  result: Result<PackageData>,
  output: CommandOutput,
  context: PackageRenderContext
): number {
  const icon = (emoji: string) => (context.interactive ? `${emoji} ` : '');

  if (result.status === 'cancelled') {
    if (output.json) output.writeJson({ status: 'cancelled' });
    else output.logger.log('Packaging cancelled. Nothing was written.');
    return PACKAGE_EXIT_CODES.CANCELLED;
  }

  if (result.status === 'failed') {
    const hint =
      RECOVERY_HINTS[result.error.code] ?? 'Re-run with --verbose for details.';
    if (output.json) {
      output.writeJson({
        status: 'error',
        error: { code: result.error.code, message: result.error.message, hint },
        warnings: result.warnings ?? [],
      });
    } else {
      for (const warning of result.warnings ?? []) {
        output.logger.warn(`${icon('⚠️ ')}${warning}`);
      }
      output.logger.error(`${icon('❌')}${result.error.message}`);
      output.logger.error(`   ${hint}`);
    }
    return PACKAGE_EXIT_CODES.ERROR;
  }

  const data = result.data;
  const itemPath = join(context.outDir, data.itemFolder);
  const shownPath = relative(context.cwd, itemPath) || '.';
  const outOfDate = data.mode === 'check' && data.upToDate === false;

  if (output.json) {
    output.writeJson({
      status: outOfDate ? 'out-of-date' : 'success',
      mode: data.mode,
      itemName: data.itemName,
      itemPath,
      logicalId: data.logicalId,
      logicalIdSource: data.logicalIdSource,
      services: data.services,
      upToDate: data.upToDate,
      parts: data.parts,
      removedRedirectUris: data.removedRedirectUris,
      warnings: result.warnings ?? [],
    });
    return outOfDate ? PACKAGE_EXIT_CODES.ERROR : PACKAGE_EXIT_CODES.SUCCESS;
  }

  const log = output.logger.log;
  log('');
  log(`${icon('📦')}${headline(data)}`);
  log(`   Folder: ${shownPath}`);
  if (data.logicalId) {
    log(`   Logical id: ${data.logicalId} (${describeSource(data)})`);
  } else if (data.mode === 'plan') {
    log('   Logical id: a new GUID will be generated');
  }
  log('');
  for (const part of data.parts) log(`   ${formatPart(part)}`);
  for (const uri of data.removedRedirectUris) {
    log(`   Left out stage-specific redirect URI ${uri}`);
  }
  for (const warning of result.warnings ?? []) {
    output.logger.warn(`${icon('⚠️ ')}${warning}`);
  }
  log('');

  if (outOfDate) {
    output.logger.error(
      `${icon('❌')}${shownPath} is out of date with the project source.`
    );
    output.logger.error(
      "   Run 'rayfin package' with the same --out and commit the result."
    );
    return PACKAGE_EXIT_CODES.ERROR;
  }
  if (data.mode === 'write') {
    log(
      data.upToDate
        ? 'Next: nothing changed, so there is nothing new to commit.'
        : "Next: commit the folder, then use 'Update from Git' in the Fabric workspace."
    );
  } else if (data.mode === 'plan') {
    log('Dry run: nothing was built or written.');
  }
  return PACKAGE_EXIT_CODES.SUCCESS;
}

function headline(data: PackageData): string {
  if (data.mode === 'plan') return `Would package ${data.itemName}`;
  if (data.mode === 'check') {
    return data.upToDate
      ? `${data.itemName} definition is up to date`
      : `${data.itemName} definition has changes`;
  }
  return `Packaged ${data.itemName} as a Fabric AppBackend definition`;
}

function describeSource(data: PackageData): string {
  if (data.logicalIdSource === 'existing') return 'kept from .platform';
  if (data.logicalIdSource === 'provided') return 'from --logical-id';
  return 'new';
}

function formatPart(part: PackagedPart): string {
  const size = part.bytes === null ? '' : ` (${formatBytes(part.bytes)})`;
  return `${part.status.padEnd(9)} ${part.path}${size}`;
}
