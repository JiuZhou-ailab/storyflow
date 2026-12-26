import { describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import bundled from '../../../../../apps/electron/resources/permissions/default.json';
import { getBashRejectionReason } from '../mode-manager.ts';
import { SAFE_MODE_CONFIG } from '../mode-types.ts';
import { isPowerShellAvailable, setPowerShellValidatorRoot, validatePowerShellCommand } from '../powershell-validator.ts';

setPowerShellValidatorRoot(join(import.meta.dir, '..'));

const config = {
  ...SAFE_MODE_CONFIG,
  readOnlyBashPatterns: bundled.allowedBashPatterns.map(({ pattern, comment }) => ({
    regex: new RegExp(pattern),
    source: pattern,
    comment,
  })),
};

describe('bundled Bash help permissions', () => {
  it.each([
    'bash -c x --help',
    'sh -c x -h',
    'python3 -c x -h',
    'rm -rf x --help',
  ])('rejects %s', (command) => {
    expect(getBashRejectionReason(command, config)).not.toBeNull();
  });

  it.each(['ls --help', 'git --help', 'craft-agent label --help'])(
    'allows %s',
    (command) => {
      expect(getBashRejectionReason(command, config)).toBeNull();
    },
  );
});

describe.skipIf(!isPowerShellAvailable())('bundled PowerShell permissions', () => {
  it.each([
    'end { Get-Process }\nclean { Set-Content file.txt pwn }',
    'begin { Get-Process }\nclean { Get-Service }',
    'using module .\\side.psm1; Get-Process',
    'dynamicparam { Set-Content file.txt pwn } end { Get-Process }',
    'param([ValidateScript({ Set-Content file.txt pwn })]$x); Get-Process',
  ])('rejects scripts with unvalidated blocks or statements: %s', (command) => {
    expect(getBashRejectionReason(command, config)).not.toBeNull();
  });

  it('allows fully validated named blocks', () => {
    const command = 'begin { Get-Process } process { Get-ChildItem } end { Get-Service }';
    expect(getBashRejectionReason(command, config)).toBeNull();
  });

  it.each(['ForEach-Object', 'foreach', '%'])('blocks %s even if explicitly allowlisted', (cmdlet) => {
    const command = `${cmdlet} -MemberName Delete`;
    const result = validatePowerShellCommand(`Get-Item file.txt | ${command}`, [
      { regex: /.*/, source: '.*', comment: 'Allow all cmdlets' },
    ]);
    expect(result).toMatchObject({ allowed: false, reason: { type: 'unsafe_command', command } });
  });
});

describe('bundled pipeline permissions with or without PowerShell', () => {
  it.each([
    'Get-Item file.txt | ForEach-Object Delete',
    'Get-Item file.txt | ForEach-Object -MemberName Delete',
    'gci -Filter file.txt | ForEach-Object -MemberName Delete',
    'Get-Item . | ForEach-Object -MemberName CreateSubdirectory -ArgumentList evil-dir',
    'Get-Item file.txt | ForEach-Object -MemberName CopyTo -ArgumentList copy.txt',
    'Get-Item file.txt | foreach-object -MemberName:$method',
  ])('rejects implicit member invocation: %s', (command) => {
    expect(getBashRejectionReason(command, config)).not.toBeNull();
  });
});
