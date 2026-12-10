// input: Allowlisted and disallowed macOS install commands plus edge-case command strings
// output: Unit regression coverage for admin approval classification, policy validation, and osascript wrapping
// pos: Security contract tests for shared macOS admin-elevation helpers

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  parseAdminApprovalCommand,
  validateAdminApprovalCommand,
  wrapCommandForMacAdminPrompt,
} from '../admin-approval.ts';
import { classifyAdminApproval } from '../pre-tool-use.ts';

let originalPlatform: PropertyDescriptor | undefined;

function setPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

describe('parseAdminApprovalCommand & validateAdminApprovalCommand', () => {
  describe('allowlisted brew install --cask commands', () => {
    const validCases: Array<{ command: string; caskName: string }> = [
      { command: 'brew install --cask docker', caskName: 'docker' },
      { command: '  brew install --cask visual-studio-code  ', caskName: 'visual-studio-code' },
      { command: 'brew install --cask 1password', caskName: '1password' },
      { command: 'brew install --cask firefox@nightly', caskName: 'firefox@nightly' },
      { command: 'brew install --cask app_name.v2+beta', caskName: 'app_name.v2+beta' },
      { command: 'brew install --cask --force docker', caskName: 'docker' },
      { command: 'brew install --cask docker --force', caskName: 'docker' },
      { command: 'brew install --force --cask --verbose --no-quarantine visual-studio-code', caskName: 'visual-studio-code' },
      { command: 'brew install --cask --adopt --quiet --require-sha raycast', caskName: 'raycast' },
      { command: 'brew install --cask --skip-cask-deps --no-binaries --dry-run vlc', caskName: 'vlc' },
      { command: 'brew install --cask -f -v -q -y --display-times cursor', caskName: 'cursor' },
      { command: 'brew install --cask --language=zh-CN firefox', caskName: 'firefox' },
      { command: 'brew install --cask firefox --language en-US,zh-Hans', caskName: 'firefox' },
      { command: "brew install --cask 'docker'", caskName: 'docker' },
      { command: 'brew install --cask "visual-studio-code"', caskName: 'visual-studio-code' },
    ];

    for (const { command, caskName } of validCases) {
      it(`allows: ${command}`, () => {
        const parsed = parseAdminApprovalCommand(command);
        expect(parsed).toEqual({
          kind: 'brew_install_cask',
          command: command.trim(),
          caskName,
        });
        expect(validateAdminApprovalCommand(command).allowed).toBe(true);
      });
    }
  });

  describe('allowlisted brew upgrade --cask commands', () => {
    const validCases: Array<{ command: string; caskName: string }> = [
      { command: 'brew upgrade --cask docker', caskName: 'docker' },
      { command: 'brew upgrade --cask --greedy google-chrome', caskName: 'google-chrome' },
      { command: 'brew upgrade --cask -g --no-quit --force docker', caskName: 'docker' },
      { command: 'brew upgrade --cask --greedy-latest --greedy-auto-updates --verbose slack', caskName: 'slack' },
      { command: 'brew upgrade --force --cask --quiet firefox@beta', caskName: 'firefox@beta' },
      { command: 'brew upgrade --cask --language=en zoom', caskName: 'zoom' },
    ];

    for (const { command, caskName } of validCases) {
      it(`allows: ${command}`, () => {
        const parsed = parseAdminApprovalCommand(command);
        expect(parsed).toEqual({
          kind: 'brew_upgrade_cask',
          command: command.trim(),
          caskName,
        });
        expect(validateAdminApprovalCommand(command).allowed).toBe(true);
      });
    }
  });

  describe('allowlisted installer -pkg ... -target / commands', () => {
    const validCases: Array<{ command: string; pkgPath: string }> = [
      { command: 'installer -pkg /tmp/MyApp.pkg -target /', pkgPath: '/tmp/MyApp.pkg' },
      { command: 'installer -pkg /Users/alice/Downloads/App_1.2.3+build-4.pkg -target /', pkgPath: '/Users/alice/Downloads/App_1.2.3+build-4.pkg' },
      { command: 'installer -pkg "/Users/alice/Downloads/My App (1.0).pkg" -target /', pkgPath: '/Users/alice/Downloads/My App (1.0).pkg' },
      { command: "installer -pkg '/Users/alice/Downloads/My App (1.0).pkg' -target /", pkgPath: '/Users/alice/Downloads/My App (1.0).pkg' },
      { command: 'installer -pkg /Users/alice/Downloads/My\\ App.pkg -target /', pkgPath: '/Users/alice/Downloads/My App.pkg' },
      { command: 'installer -pkg "/Users/测试/Downloads/安装包 (1).pkg" -target /', pkgPath: '/Users/测试/Downloads/安装包 (1).pkg' },
      { command: 'installer -pkg ~/Downloads/MyApp.pkg -target /', pkgPath: '~/Downloads/MyApp.pkg' },
      { command: 'installer -pkg ./MyApp.pkg -target /', pkgPath: './MyApp.pkg' },
      { command: 'installer -pkg /tmp/MyApp.PKG -target /', pkgPath: '/tmp/MyApp.PKG' },
      { command: 'installer -verbose -pkg /tmp/MyApp.pkg -target /', pkgPath: '/tmp/MyApp.pkg' },
      { command: 'installer -verboseR -dumplog -pkg /tmp/MyApp.pkg -target /', pkgPath: '/tmp/MyApp.pkg' },
      { command: 'installer -pkg /tmp/MyApp.pkg -target / -verboseR -lang zh-Hans', pkgPath: '/tmp/MyApp.pkg' },
      { command: 'installer -target / -pkg /tmp/MyApp.pkg', pkgPath: '/tmp/MyApp.pkg' },
      { command: "installer -pkg '/Volumes/Install App/Install App.pkg' -target '/'", pkgPath: '/Volumes/Install App/Install App.pkg' },
    ];

    for (const { command, pkgPath } of validCases) {
      it(`allows: ${command}`, () => {
        const parsed = parseAdminApprovalCommand(command);
        expect(parsed).toEqual({
          kind: 'mac_installer_pkg',
          command: command.trim(),
          pkgPath,
          target: '/',
        });
        expect(validateAdminApprovalCommand(command).allowed).toBe(true);
      });
    }
  });

  describe('rejects multi-command chaining, shell metacharacters, and control characters', () => {
    const rejectedCases: string[] = [
      // Separators & chaining
      'brew install --cask docker; id',
      'brew install --cask docker ; whoami',
      'brew install --cask docker && whoami',
      'brew install --cask docker || whoami',
      'brew install --cask docker | cat',
      'brew install --cask docker &',
      'brew upgrade --cask docker && id',
      'installer -pkg /tmp/app.pkg -target /; id',
      'installer -pkg /tmp/app.pkg -target / && whoami',
      'installer -pkg /tmp/app.pkg -target / || whoami',
      'installer -pkg /tmp/app.pkg -target / | tee /tmp/out',
      'installer -pkg /tmp/app.pkg -target / &',
      // Newlines & control characters
      'brew install --cask docker\nid',
      'brew install --cask docker\rid',
      'brew install --cask docker\r\nid',
      'brew install --cask docker\n',
      'brew install --cask docker\0',
      'brew install --cask\tdocker',
      'brew install --cask docker\u2028id',
      'installer -pkg /tmp/app.pkg -target /\nid',
      // Command / variable / process substitution
      'brew install --cask $(whoami)',
      'brew install --cask foo$(id)',
      'brew install --cask `whoami`',
      'brew install --cask $PKG',
      'brew install --cask ${PKG}',
      'brew install --cask "$PKG"',
      'brew install --cask "$(whoami)"',
      "brew install --cask '$PKG'",
      'installer -pkg /tmp/$(id).pkg -target /',
      'installer -pkg "/tmp/$(id).pkg" -target /',
      "installer -pkg '/tmp/$(id).pkg' -target /",
      'installer -pkg "/tmp/`id`.pkg" -target /',
      "installer -pkg '/tmp/`id`.pkg' -target /",
      'installer -pkg /tmp/$USER/app.pkg -target /',
      'installer -pkg "/tmp/$USER/app.pkg" -target /',
      "installer -pkg '/tmp/app$1.pkg' -target /",
      'installer -pkg <(cat /tmp/app.pkg) -target /',
      // Redirects, comments, globs, subshells, env prefixes
      'brew install --cask docker > /tmp/out',
      'brew install --cask docker >> /tmp/out',
      'brew install --cask docker 2>&1',
      'brew install --cask docker < /dev/null',
      'installer -pkg /tmp/app.pkg -target / > /tmp/log',
      'brew install --cask docker # comment',
      'installer -pkg /tmp/*.pkg -target /',
      'installer -pkg /tmp/app?.pkg -target /',
      'installer -pkg /tmp/[a-z].pkg -target /',
      '(brew install --cask docker)',
      '{ brew install --cask docker; }',
      'PATH=/tmp/evil brew install --cask docker',
      'HOMEBREW_CASK_OPTS=--appdir=/tmp brew install --cask docker',
      // Quote breakout, malformed quoting, backslash escapes
      "brew install --cask foo'; id; '",
      "brew install --cask 'docker'; id",
      'brew install --cask "docker"; id',
      "brew install --cask 'docker''firefox'",
      "brew install --cask 'docker",
      'brew install --cask "docker',
      "b'r'ew install --cask docker",
      "'brew' install --cask docker",
      'installer -pkg "/tmp/a.pkg\\" ; id" -target /',
      'installer -pkg /tmp/a\\;id.pkg -target /',
      'installer -pkg /tmp/a\\\\b.pkg -target /',
      "installer -pkg $'/tmp/a.pkg' -target /",
      'installer -pkg /tmp/MyApp(1).pkg -target /',
      'installer -pkg /tmp/My App.pkg -target /',
    ];

    for (const command of rejectedCases) {
      it(`rejects: ${JSON.stringify(command)}`, () => {
        expect(parseAdminApprovalCommand(command)).toBeNull();
        const validation = validateAdminApprovalCommand(command);
        expect(validation.allowed).toBe(false);
      });
    }
  });

  describe('rejects non-allowlisted commands, multiple targets, and unsafe options/paths', () => {
    const rejectedCases: string[] = [
      '',
      '   ',
      'sudo brew install --cask docker',
      'sudo installer -pkg /tmp/app.pkg -target /',
      'brew install docker',
      'brew install --formula docker',
      'brew install --cask',
      'brew install --cask --force',
      'brew upgrade --cask',
      'brew upgrade --cask --greedy',
      'brew install --cask docker firefox',
      'brew upgrade --cask docker firefox',
      'brew uninstall --cask docker',
      'brew reinstall --cask docker',
      'brew install --cask --cask docker',
      'brew install --cask --debug docker',
      'brew install --cask -d docker',
      'brew install --cask --interactive docker',
      'brew install --cask -i docker',
      'brew install --cask --zap docker',
      'brew install --cask --appdir=/etc docker',
      'brew install --cask --unknown-flag docker',
      'brew install --cask --language docker',
      'brew install --cask --language=en --language=zh docker',
      'brew install --cask /tmp/evil.rb',
      'brew install --cask ./evil.rb',
      'brew install --cask evil.rb',
      'brew install --cask https://example.com/evil.rb',
      'brew install --cask tap/repo/cask',
      'brew install --cask -docker',
      'brew install --cask a..b',
      'installer -pkg /tmp/app.pkg',
      'installer -target /',
      'installer -pkg /tmp/app.pkg -target /Volumes/External',
      'installer -pkg /tmp/app.pkg -target /foo',
      'installer -pkg /tmp/app.pkg -target / -allowUntrusted',
      'installer -pkg /tmp/app.pkg -target / -allow',
      'installer -pkg /tmp/app.pkg -target / -file /tmp/config.plist',
      'installer -pkg /tmp/app.pkg -target / -applyChoiceChangesXML /tmp/choices.xml',
      'installer -pkg /tmp/app.pkg -target / -config',
      'installer -pkg /tmp/app.pkg -target / -pkg /tmp/other.pkg',
      'installer -pkg /tmp/app.pkg -target / -target /',
      'installer -pkg /tmp/script.sh -target /',
      'installer -pkg /tmp/.pkg -target /',
      'installer -pkg .pkg -target /',
      'installer -pkg /tmp/../etc/evil.pkg -target /',
      'installer -pkg ../../evil.pkg -target /',
      'installer -pkg -evil.pkg -target /',
      'installer -pkg ~root/evil.pkg -target /',
      "installer -pkg '~/Downloads/app.pkg' -target /",
      'installer -pkg "/tmp/a;b.pkg" -target /',
      "installer -pkg '/tmp/a;b.pkg' -target /",
      'installer -pkg /tmp/app.pkg -target / extra-arg',
      'rm -rf /',
    ];

    for (const command of rejectedCases) {
      it(`rejects: ${JSON.stringify(command)}`, () => {
        expect(parseAdminApprovalCommand(command)).toBeNull();
        expect(validateAdminApprovalCommand(command).allowed).toBe(false);
      });
    }
  });
});

describe('classifyAdminApproval', () => {
  beforeEach(() => {
    originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  });

  afterEach(() => {
    if (originalPlatform) {
      Object.defineProperty(process, 'platform', originalPlatform);
    }
  });

  it('classifies brew install --cask with flags before the cask name accurately', () => {
    setPlatform('darwin');
    const result = classifyAdminApproval('brew install --cask --force visual-studio-code');
    expect(result).not.toBeNull();
    expect(result!.promptType).toBe('admin_approval');
    expect(result!.appName).toBe('Visual Studio Code');
    expect(result!.description).toBe('Admin approval required for cask install: visual-studio-code');
    expect(result!.command).toBe('brew install --cask --force visual-studio-code');
    expect(result!.requiresSystemPrompt).toBe(true);
    expect(result!.rememberForMinutes).toBe(10);
    expect(result!.approvalTtlSeconds).toBe(120);
    expect(result!.commandHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('classifies brew upgrade --cask and respects non-darwin platform', () => {
    setPlatform('linux');
    const result = classifyAdminApproval('brew upgrade --cask --greedy docker');
    expect(result).not.toBeNull();
    expect(result!.promptType).toBe('admin_approval');
    expect(result!.appName).toBe('Docker');
    expect(result!.description).toBe('Admin approval required for cask upgrade: docker');
    expect(result!.requiresSystemPrompt).toBe(false);
  });

  it('classifies macOS installer -pkg command', () => {
    setPlatform('darwin');
    const result = classifyAdminApproval('installer -verboseR -pkg "/Users/alice/Downloads/My App.pkg" -target /');
    expect(result).not.toBeNull();
    expect(result!.promptType).toBe('admin_approval');
    expect(result!.appName).toBe('Installer Package');
    expect(result!.requiresSystemPrompt).toBe(true);
    expect(result!.rememberForMinutes).toBe(5);
  });

  it('returns null for disallowed or chained commands', () => {
    setPlatform('darwin');
    expect(classifyAdminApproval('brew install --cask docker && id')).toBeNull();
    expect(classifyAdminApproval('installer -pkg /tmp/app.pkg -target /; id')).toBeNull();
    expect(classifyAdminApproval('brew install docker')).toBeNull();
  });
});

describe('wrapCommandForMacAdminPrompt', () => {
  it('passes the command as a POSIX single-quoted argv to a static osascript runner', () => {
    const wrapped = wrapCommandForMacAdminPrompt('brew install --cask docker');
    expect(wrapped).toBe(
      "osascript -e 'on run argv' -e 'do shell script (item 1 of argv) with administrator privileges' -e 'end run' -- 'brew install --cask docker'",
    );
  });

  it('escapes single quotes for POSIX shell without introducing invalid AppleScript escapes', () => {
    const command = "installer -pkg '/tmp/My App $1 \"v2\" \\test.pkg' -target /";
    const wrapped = wrapCommandForMacAdminPrompt(command);

    expect(wrapped).toContain("-- 'installer -pkg '\\''/tmp/My App $1 \"v2\" \\test.pkg'\\'' -target /'");
    expect(wrapped).not.toContain('\\$');
  });

  it('throws on empty commands or commands containing control characters / newlines', () => {
    expect(() => wrapCommandForMacAdminPrompt('')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('   ')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('brew install --cask docker\nid')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('brew install --cask docker\rid')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('brew install --cask docker\0')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('brew install --cask\tdocker')).toThrow();
    expect(() => wrapCommandForMacAdminPrompt('brew install --cask docker\u2028id')).toThrow();
  });

  it('round-trips special characters safely through real /bin/sh and osascript on macOS', () => {
    if (process.platform !== 'darwin') {
      return;
    }

    const inputs = [
      'brew install --cask docker',
      "installer -pkg '/Users/alice/Downloads/My App (1.0).pkg' -target /",
      'installer -pkg "/Users/测试/Downloads/安装包 (1).pkg" -target /',
      "installer -pkg '/tmp/Price$100 \"quoted\" \\slash.pkg' -target /",
      "brew install --cask foo'; echo OUTER_SHELL_PWNED; $(id) `id` '",
    ];

    for (const input of inputs) {
      const wrapped = wrapCommandForMacAdminPrompt(input);
      // Replace execution step with `return item 1 of argv` to verify shell + osascript parsing
      // without invoking privileged execution or triggering a system password dialog.
      const dryRunCommand = wrapped.replace(
        'do shell script (item 1 of argv) with administrator privileges',
        'return item 1 of argv',
      );
      expect(dryRunCommand).not.toBe(wrapped);

      const proc = spawnSync('/bin/sh', ['-c', dryRunCommand], { encoding: 'utf8' });
      expect(proc.status).toBe(0);
      expect(proc.stderr).toBe('');
      expect(proc.stdout.replace(/\r?\n$/, '')).toBe(input);
    }
  });
});
