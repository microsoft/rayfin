import { resolve } from 'path';

import {
  cancellationTokenFromSignal,
  type Progress,
} from '@microsoft/rayfin-tools-common/_internal/adapters';
import {
  runPackageWorkflow,
  type PackageMode,
} from '@microsoft/rayfin-tools-common/_internal/workflows';
import { Command } from 'commander';

import { createCommandOutput } from '../../adapters/command-output.js';
import { resolveCommandFlags } from '../../utils/output-mode.js';

import { createPackageDeps } from './package-deps.js';
import { PACKAGE_EXIT_CODES, renderPackageResult } from './package-render.js';

interface PackageCommandOptions {
  out: string;
  itemName?: string;
  logicalId?: string;
  skipBuild?: boolean;
  check?: boolean;
  dryRun?: boolean;
}

/** `rayfin package`: write the app as a Fabric Git-integration item definition. @internal */
export function createPackageCommand(): Command {
  return new Command('package')
    .description(
      'Build the app and write it as a Fabric AppBackend item definition for Git integration (no sign-in, no deployment)'
    )
    .requiredOption(
      '-o, --out <dir>',
      'Path to the folder Fabric Git integration syncs (the item is written to <dir>/<name>.AppBackend)'
    )
    .option(
      '--item-name <name>',
      'Display name of the Fabric item (defaults to id in rayfin.yml, as rayfin up does)'
    )
    .option(
      '--logical-id <guid>',
      'Logical id written to .platform (defaults to the existing one, or a new GUID on first run)'
    )
    .option(
      '--skip-build',
      'Skip build commands and package the existing build output',
      false
    )
    .option(
      '--check',
      'Build and compare with the item folder without writing (exits 1 when it is out of date)',
      false
    )
    .option(
      '-n, --dry-run',
      'Preview operations without creating or modifying resources',
      false
    )
    .option('--json', 'Output result as JSON to stdout', false)
    .option('-v, --verbose', 'Enable verbose debug output to stderr', false)
    .addHelpText(
      'after',
      `
Examples:
  $ rayfin package --out ../fabric-workspace
  $ rayfin package --out ../fabric-workspace --check
  $ rayfin package --out ./fabric --skip-build --json`
    )
    .action(async function (this: Command, options: PackageCommandOptions) {
      const { mode } = resolveCommandFlags(this);
      const output = createCommandOutput(this);

      if (options.check && options.dryRun) {
        const message = '--check and --dry-run cannot be used together.';
        const hint =
          'Use --check to compare built output, or --dry-run to preview without building.';
        if (output.json) {
          output.writeJson({
            status: 'error',
            error: { code: 'invalid-options', message, hint },
          });
        } else {
          output.logger.error(
            `${mode === 'interactive' ? '❌ ' : ''}${message}`
          );
          output.logger.error(`   ${hint}`);
        }
        process.exitCode = PACKAGE_EXIT_CODES.ERROR;
        return;
      }

      const packageMode: PackageMode = options.check
        ? 'check'
        : options.dryRun
          ? 'plan'
          : 'write';
      const outDir = resolve(process.cwd(), options.out);
      const progress: Progress = output.json
        ? { report: () => {} }
        : {
            report: ({ message }) => {
              if (message) {
                output.logger.log(
                  mode === 'interactive'
                    ? `🔄 ${message}...`
                    : `[rayfin package] ${message}...`
                );
              }
            },
          };

      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      try {
        const result = await runPackageWorkflow(
          {
            projectPath: process.cwd(),
            mode: packageMode,
            itemName: options.itemName,
            logicalId: options.logicalId,
            skipBuild: options.skipBuild,
          },
          createPackageDeps({
            outDir,
            progress,
            diagnostics: output.diagnostics,
            buildOutput: output.json ? 'on-failure' : 'inherit',
            cancellation: cancellationTokenFromSignal(controller.signal),
          })
        );
        process.exitCode = renderPackageResult(result, output, {
          outDir,
          interactive: mode === 'interactive',
          cwd: process.cwd(),
        });
      } finally {
        process.removeListener('SIGINT', cancel);
      }
    });
}

/** Registered `rayfin package` command. @internal */
export const packageCommand = createPackageCommand();
