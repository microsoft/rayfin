import { Command, Help, Option } from 'commander';

import { getVersionString } from './utils/version.js';

// Kept local to avoid importing output-mode.ts (which pulls in `ora`) into the
// lightweight help/version startup path.
const OUTPUT_MODE_CHOICES = ['interactive', 'plain', 'json'] as const;

interface TopLevelCommandSummary {
  name: string;
  description: string;
  hasOptions?: boolean;
  argument?: string;
}

/**
 * Lightweight top-level command descriptors used to render `rayfin --help`
 * without eagerly importing all command modules and their heavy transitive
 * dependencies (TypeScript, MSAL, OpenTelemetry, Apache Arrow, archiver, etc.).
 *
 * Parity with the full CLI command tree is enforced by unit tests in
 * `root-command.test.ts`.
 * @internal
 */
export const TOP_LEVEL_COMMANDS: readonly TopLevelCommandSummary[] = [
  {
    name: 'init',
    hasOptions: true,
    argument: '[directory]',
    description: 'Create a new Rayfin project',
  },
  {
    name: 'dev',
    hasOptions: true,
    argument: '[project-path]',
    description: 'Start a local development session against a Rayfin backend',
  },
  {
    name: 'up',
    hasOptions: true,
    description: 'Deploy the application to Fabric as a Rayfin item',
  },
  {
    name: 'secret',
    description: 'Manage secrets for deployed Rayfin items',
  },
  {
    name: 'functions',
    description: 'Manage Rayfin functions',
  },
  {
    name: 'connector',
    description: 'Manage external data connectors',
  },
  {
    name: 'env',
    hasOptions: true,
    description:
      'Emit framework-specific .env.local from rayfin/.env (RAYFIN_PUBLIC_* only)',
  },
  {
    name: 'login',
    hasOptions: true,
    description: 'Sign in to the Rayfin platform',
  },
  {
    name: 'logout',
    description: 'Sign out and clear cached credentials',
  },
  {
    name: 'docs',
    description:
      'Query Rayfin docs from installed packages; use discover for packages not yet installed.',
  },
];

/**
 * Selects init-only registration without interpreting command arguments.
 * Commander still owns validation; ambiguous prefixes use the full graph.
 * @internal `argv` includes the executable and entry-script paths.
 */
export function isInitInvocation(argv: readonly string[]): boolean {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === 'init') return true;
    if (['-y', '--yes', '--json', '--verbose'].includes(arg)) continue;
    if (arg === '--output') {
      i += 1;
      if (i >= argv.length) return false;
      continue;
    }
    if (arg.startsWith('--output=')) continue;
    return false;
  }
  return false;
}

/**
 * Conservative argv inspection: returns `true` when the invocation only needs
 * top-level help or version output (`rayfin`, `rayfin --help`, `rayfin -h`,
 * `rayfin help`, `rayfin --version`, `rayfin -V`, optionally preceded by valid
 * root flags). Subcommand help (`rayfin help up`, `rayfin up --help`) and any
 * unknown option or invalid `--output` value return `false` so the full CLI
 * graph handles them identically.
 * @internal `argv` includes the executable and entry-script paths.
 */
export function isTopLevelHelpOrVersionInvocation(
  argv: readonly string[]
): boolean {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (
      arg === '--help' ||
      arg === '-h' ||
      arg === '--version' ||
      arg === '-V'
    ) {
      return true;
    }
    if (arg === 'help') {
      return i === argv.length - 1;
    }
    if (['-y', '--yes', '--json', '--verbose'].includes(arg)) {
      continue;
    }
    if (arg === '--output') {
      i += 1;
      if (
        i >= argv.length ||
        !OUTPUT_MODE_CHOICES.includes(
          argv[i] as (typeof OUTPUT_MODE_CHOICES)[number]
        )
      ) {
        return false;
      }
      continue;
    }
    if (arg.startsWith('--output=')) {
      const value = arg.slice('--output='.length);
      if (
        !OUTPUT_MODE_CHOICES.includes(
          value as (typeof OUTPUT_MODE_CHOICES)[number]
        )
      ) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/** @internal Root options shared with invocation selection tests. */
export function createRootCommand(): Command {
  return (
    new Command()
      .name('rayfin')
      .description(
        'CLI for the Rayfin platform - Data API Builder tooling and services'
      )
      .version(getVersionString())
      .option('-y, --yes', 'Auto-accept all confirmation prompts', false)
      // resolveRootOutputFlags OR-merges these with subcommand flags; using
      // optsWithGlobals would let local false defaults hide root selections.
      .addOption(
        new Option(
          '--output <mode>',
          'Output format for the invoked subcommand'
        ).choices([...OUTPUT_MODE_CHOICES])
      )
      .addOption(
        new Option(
          '--verbose',
          'Enable verbose output for the invoked subcommand'
        ).default(false)
      )
      .addOption(
        new Option(
          '--json',
          'Emit machine-readable JSON output from the invoked subcommand'
        ).default(false)
      )
      .showSuggestionAfterError(true)
      .showHelpAfterError('(add --help for additional information)')
  );
}

/**
 * Build a lightweight Commander program containing the root options and
 * top-level command descriptions so `rayfin --help` and `rayfin --version`
 * render identically to the full CLI without importing heavy subcommands.
 * @internal
 */
export function createFastHelpProgram(): Command {
  const program = createRootCommand();
  const commandsWithOptions = new WeakSet<Command>();
  const defaultSubcommandTerm = Help.prototype.subcommandTerm;

  program.configureHelp({
    subcommandTerm(cmd) {
      const term = defaultSubcommandTerm.call(this, cmd);
      if (!commandsWithOptions.has(cmd)) {
        return term;
      }
      const spaceIndex = term.indexOf(' ');
      return spaceIndex === -1
        ? `${term} [options]`
        : `${term.slice(0, spaceIndex)} [options]${term.slice(spaceIndex)}`;
    },
  });

  for (const entry of TOP_LEVEL_COMMANDS) {
    const stub = new Command(entry.name).description(entry.description);
    if (entry.hasOptions) {
      commandsWithOptions.add(stub);
    }
    if (entry.argument) {
      stub.argument(entry.argument);
    }
    program.addCommand(stub);
  }
  return program;
}
