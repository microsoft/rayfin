import { describe, expect, it } from 'vitest';

import {
  createFastHelpProgram,
  createRootCommand,
  isInitInvocation,
  isTopLevelHelpOrVersionInvocation,
} from '../root-command.js';

const argv = (...args: string[]) => ['node', 'rayfin', ...args];

describe('isInitInvocation', () => {
  it.each([
    ['init'],
    ['init', 'child'],
    ['init', '--help'],
    ['init', '-h'],
    ['init', 'ai-files', '--help'],
    ['--yes', '--json', 'init', 'child'],
    ['--output', 'json', 'init'],
    ['--output=plain', '--yes', 'init'],
    ['init', '--unknown-option'],
  ])('selects init for command arguments %j', (...args) => {
    expect(isInitInvocation(argv(...args))).toBe(true);
  });

  it.each([
    [],
    ['--yes'],
    ['--help'],
    ['-h', 'init'],
    ['--help', 'init'],
    ['--version', 'init'],
    ['-V', 'init'],
    ['help', 'init'],
    ['up', 'init'],
    ['docs', 'search', 'init'],
    ['--unknown-option', 'init'],
    ['--unknown-option=init'],
    ['--yes=true', 'init'],
    ['--', 'init'],
    ['--output'],
    ['--output', 'init'],
    ['--output=init'],
    ['--output', 'init', '--help'],
    ['--output', 'json', '--unknown-option', 'init'],
    ['--output=plain', 'not-a-command', 'init'],
    ['init-other'],
    ['INIT'],
  ])('uses the full graph for command arguments %j', (...args) => {
    expect(isInitInvocation(argv(...args))).toBe(false);
  });

  it('recognizes the non-terminating boolean options declared by the root', () => {
    const root = createRootCommand();
    for (const option of root.options) {
      if (!option.isBoolean() || option.long === '--version') continue;
      for (const flag of [option.short, option.long]) {
        if (flag) expect(isInitInvocation(argv(flag, 'init')), flag).toBe(true);
      }
    }
  });

  it('recognizes each output mode declared by the root', () => {
    const option = createRootCommand().options.find(
      ({ long }) => long === '--output'
    );
    expect(option?.argChoices?.length).toBeGreaterThan(0);
    for (const mode of option?.argChoices ?? []) {
      expect(isInitInvocation(argv('--output', mode, 'init'))).toBe(true);
      expect(isInitInvocation(argv(`--output=${mode}`, 'init'))).toBe(true);
    }
  });
});

describe('isTopLevelHelpOrVersionInvocation', () => {
  it.each([
    [],
    ['--help'],
    ['-h'],
    ['help'],
    ['--version'],
    ['-V'],
    ['--yes'],
    ['--yes', '--help'],
    ['--verbose', '-h'],
    ['--json', '--version'],
    ['--output', 'json', '--help'],
    ['--output=plain', '-V'],
    ['--help', 'up'],
    ['-h', 'init'],
  ])('selects the fast top-level path for %j', (...args) => {
    expect(isTopLevelHelpOrVersionInvocation(argv(...args))).toBe(true);
  });

  it.each([
    ['init'],
    ['init', '--help'],
    ['up', '--help'],
    ['docs', '--help'],
    ['help', 'up'],
    ['help', 'init'],
    ['--unknown-option'],
    ['--unknown-option', '--help'],
    ['--output'],
    ['--output', 'invalid', '--help'],
    ['--output=invalid', '--help'],
    ['--', '--help'],
  ])('falls back to the full CLI graph for %j', (...args) => {
    expect(isTopLevelHelpOrVersionInvocation(argv(...args))).toBe(false);
  });
});

describe('createFastHelpProgram', () => {
  it('renders top-level --help and --version output identical to the full CLI', async () => {
    const { cli } = await import('../index.js');
    const fastProgram = createFastHelpProgram();

    expect(fastProgram.version()).toBe(cli.version());
    expect(fastProgram.helpInformation()).toBe(cli.helpInformation());
  });

  it('registers no synthetic placeholder options on subcommand stubs', () => {
    const fastProgram = createFastHelpProgram();

    expect(fastProgram.helpInformation()).not.toContain('placeholder');
    for (const cmd of fastProgram.commands) {
      expect(cmd.options).toHaveLength(0);
      expect(cmd.helpInformation()).not.toContain('placeholder');
    }
  });

  it('surfaces a mismatch if a new top-level command is added only to the full CLI', async () => {
    const { Command } = await import('commander');
    const fastProgram = createFastHelpProgram();
    const withExtraCommand = createFastHelpProgram();
    withExtraCommand.addCommand(
      new Command('package').description('Emit a Fabric AppBackend definition')
    );

    expect(fastProgram.helpInformation()).not.toBe(
      withExtraCommand.helpInformation()
    );
  });
});
