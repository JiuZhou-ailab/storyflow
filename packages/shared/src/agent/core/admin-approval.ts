// input: Raw Bash command strings from ask-mode pre-tool-use checks and privileged execution requests
// output: Strict single-command allowlist validation and safe macOS osascript wrapping
// pos: Shared macOS admin-elevation command policy used by pre-tool-use and server-core broker

export type AdminApprovalCommandKind =
  | 'brew_install_cask'
  | 'brew_upgrade_cask'
  | 'mac_installer_pkg';

export type ParsedAdminApprovalCommand =
  | {
      kind: 'brew_install_cask';
      command: string;
      caskName: string;
    }
  | {
      kind: 'brew_upgrade_cask';
      command: string;
      caskName: string;
    }
  | {
      kind: 'mac_installer_pkg';
      command: string;
      pkgPath: string;
      target: '/';
    };

export type AdminApprovalValidationResult =
  | { allowed: true; parsed: ParsedAdminApprovalCommand }
  | { allowed: false; reason: string };

const POLICY_REJECTION_REASON =
  'Privileged execution policy only allows a single brew cask install/upgrade or installer -pkg <safe .pkg> -target / command without shell metacharacters';

const UNQUOTED_SHELL_META_REGEX = /[;|&<>()`${}*?[\]!#'"^%]/;
const CASK_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9@._+-]*$/;
const BREW_LANGUAGE_LIST_REGEX =
  /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*(?:,[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*)*$/;
const ISO_LANG_REGEX = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/;
const SAFE_UNQUOTED_PKG_PATH_REGEX = /^[\p{L}\p{N}/._+@, -]+$/u;
const SAFE_QUOTED_PKG_PATH_REGEX = /^[\p{L}\p{N}/._+@, ()-]+$/u;

const MAX_CASK_NAME_LENGTH = 128;
const MAX_PKG_PATH_LENGTH = 1024;

const BREW_INSTALL_CASK_FLAGS = new Set([
  '-f',
  '--force',
  '-v',
  '--verbose',
  '-q',
  '--quiet',
  '-n',
  '--dry-run',
  '-y',
  '--yes',
  '--no-ask',
  '--adopt',
  '--no-quarantine',
  '--require-sha',
  '--skip-cask-deps',
  '--binaries',
  '--no-binaries',
  '--display-times',
]);

const BREW_UPGRADE_CASK_FLAGS = new Set([
  '-f',
  '--force',
  '-v',
  '--verbose',
  '-q',
  '--quiet',
  '-n',
  '--dry-run',
  '-g',
  '--greedy',
  '--greedy-latest',
  '--greedy-auto-updates',
  '--no-quit',
  '--no-quarantine',
  '--require-sha',
  '--skip-cask-deps',
  '--binaries',
  '--no-binaries',
  '--display-times',
]);

const INSTALLER_BOOL_FLAGS = new Set([
  '-verbose',
  '-verboseR',
  '-dumplog',
]);

interface ShellToken {
  value: string;
  quote: 'none' | 'single' | 'double';
  hasEscapedSpace: boolean;
}

function hasControlCharacter(input: string): boolean {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function trimAsciiSpaces(input: string): string {
  return input.replace(/^ +| +$/g, '');
}

function isPlainUnquotedToken(token: ShellToken): boolean {
  return token.quote === 'none' && !token.hasEscapedSpace;
}

/**
 * Tokenize a single simple command with strict POSIX quoting rules.
 *
 * Rejects control characters, newlines, shell operators/metacharacters,
 * active expansions inside double quotes, quote concatenation, and
 * arbitrary backslash escapes (only `\ ` is permitted for escaped spaces).
 */
function tokenizeStrictSingleCommand(trimmed: string): ShellToken[] | null {
  if (!trimmed) {
    return null;
  }

  const tokens: ShellToken[] = [];
  let i = 0;

  while (i < trimmed.length) {
    while (i < trimmed.length && trimmed[i] === ' ') {
      i++;
    }
    if (i >= trimmed.length) {
      break;
    }

    const startChar = trimmed[i]!;

    if (startChar === "'") {
      const end = trimmed.indexOf("'", i + 1);
      if (end === -1) {
        return null;
      }
      if (end + 1 < trimmed.length && trimmed[end + 1] !== ' ') {
        return null;
      }
      const value = trimmed.slice(i + 1, end);
      if (!value) {
        return null;
      }
      tokens.push({ value, quote: 'single', hasEscapedSpace: false });
      i = end + 1;
      continue;
    }

    if (startChar === '"') {
      let j = i + 1;
      while (j < trimmed.length && trimmed[j] !== '"') {
        const ch = trimmed[j]!;
        if (ch === '$' || ch === '`' || ch === '\\') {
          return null;
        }
        j++;
      }
      if (j >= trimmed.length) {
        return null;
      }
      if (j + 1 < trimmed.length && trimmed[j + 1] !== ' ') {
        return null;
      }
      const value = trimmed.slice(i + 1, j);
      if (!value) {
        return null;
      }
      tokens.push({ value, quote: 'double', hasEscapedSpace: false });
      i = j + 1;
      continue;
    }

    let j = i;
    let value = '';
    let hasEscapedSpace = false;

    while (j < trimmed.length && trimmed[j] !== ' ') {
      const ch = trimmed[j]!;
      if (ch === '\\') {
        if (j + 1 < trimmed.length && trimmed[j + 1] === ' ') {
          value += ' ';
          hasEscapedSpace = true;
          j += 2;
          continue;
        }
        return null;
      }
      if (UNQUOTED_SHELL_META_REGEX.test(ch)) {
        return null;
      }
      value += ch;
      j++;
    }

    if (!value) {
      return null;
    }
    tokens.push({ value, quote: 'none', hasEscapedSpace });
    i = j;
  }

  return tokens.length > 0 ? tokens : null;
}

function isValidCaskName(value: string): boolean {
  if (!value || value.length > MAX_CASK_NAME_LENGTH) {
    return false;
  }
  if (!CASK_NAME_REGEX.test(value)) {
    return false;
  }
  if (value.includes('..') || /\.rb$/i.test(value)) {
    return false;
  }
  return true;
}

function parseBrewCaskCommand(trimmed: string, tokens: ShellToken[]): ParsedAdminApprovalCommand | null {
  if (tokens.length < 4) {
    return null;
  }

  const commandToken = tokens[0]!;
  const actionToken = tokens[1]!;
  if (!isPlainUnquotedToken(commandToken) || commandToken.value !== 'brew') {
    return null;
  }
  if (!isPlainUnquotedToken(actionToken)) {
    return null;
  }
  if (actionToken.value !== 'install' && actionToken.value !== 'upgrade') {
    return null;
  }

  const action = actionToken.value;
  const allowedFlags = action === 'install' ? BREW_INSTALL_CASK_FLAGS : BREW_UPGRADE_CASK_FLAGS;

  let seenCaskFlag = false;
  let seenLanguage = false;
  let caskName: string | null = null;

  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i]!;

    if (isPlainUnquotedToken(tok) && tok.value === '--cask') {
      if (seenCaskFlag) {
        return null;
      }
      seenCaskFlag = true;
      continue;
    }

    if (isPlainUnquotedToken(tok) && tok.value === '--language') {
      if (seenLanguage) {
        return null;
      }
      const langTok = tokens[++i];
      if (!langTok || langTok.hasEscapedSpace || !BREW_LANGUAGE_LIST_REGEX.test(langTok.value)) {
        return null;
      }
      seenLanguage = true;
      continue;
    }

    if (isPlainUnquotedToken(tok) && tok.value.startsWith('--language=')) {
      if (seenLanguage) {
        return null;
      }
      const langVal = tok.value.slice('--language='.length);
      if (!BREW_LANGUAGE_LIST_REGEX.test(langVal)) {
        return null;
      }
      seenLanguage = true;
      continue;
    }

    if (isPlainUnquotedToken(tok) && allowedFlags.has(tok.value)) {
      continue;
    }

    if (tok.value.startsWith('-')) {
      return null;
    }

    if (caskName !== null || tok.hasEscapedSpace || !isValidCaskName(tok.value)) {
      return null;
    }

    caskName = tok.value;
  }

  if (!seenCaskFlag || caskName === null) {
    return null;
  }

  return {
    kind: action === 'install' ? 'brew_install_cask' : 'brew_upgrade_cask',
    command: trimmed,
    caskName,
  };
}

function isSafePkgPathToken(token: ShellToken): boolean {
  const value = token.value;
  if (!value || value.length > MAX_PKG_PATH_LENGTH) {
    return false;
  }
  if (value.startsWith('-') || value.startsWith(' ')) {
    return false;
  }
  if (!/\.pkg$/i.test(value)) {
    return false;
  }

  let body = value;
  if (body.startsWith('~/')) {
    if (token.quote !== 'none') {
      return false;
    }
    body = body.slice(2);
    if (!body) {
      return false;
    }
  }

  const segments = body.split('/');
  if (segments.includes('..')) {
    return false;
  }

  const fileName = segments[segments.length - 1] ?? '';
  if (fileName.length <= 4 || fileName.startsWith('.') || fileName.trim() !== fileName) {
    return false;
  }

  const allowedPattern =
    token.quote === 'none' ? SAFE_UNQUOTED_PKG_PATH_REGEX : SAFE_QUOTED_PKG_PATH_REGEX;
  return allowedPattern.test(body);
}

function parseInstallerCommand(trimmed: string, tokens: ShellToken[]): ParsedAdminApprovalCommand | null {
  if (tokens.length < 5) {
    return null;
  }

  const commandToken = tokens[0]!;
  if (!isPlainUnquotedToken(commandToken) || commandToken.value !== 'installer') {
    return null;
  }

  let pkgPath: string | null = null;
  let hasTargetRoot = false;
  let seenLang = false;

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!isPlainUnquotedToken(tok)) {
      return null;
    }

    if (tok.value === '-pkg') {
      if (pkgPath !== null) {
        return null;
      }
      const pkgTok = tokens[++i];
      if (!pkgTok || !isSafePkgPathToken(pkgTok)) {
        return null;
      }
      pkgPath = pkgTok.value;
      continue;
    }

    if (tok.value === '-target') {
      if (hasTargetRoot) {
        return null;
      }
      const targetTok = tokens[++i];
      if (!targetTok || targetTok.hasEscapedSpace || targetTok.value !== '/') {
        return null;
      }
      hasTargetRoot = true;
      continue;
    }

    if (tok.value === '-lang') {
      if (seenLang) {
        return null;
      }
      const langTok = tokens[++i];
      if (!langTok || langTok.hasEscapedSpace || !ISO_LANG_REGEX.test(langTok.value)) {
        return null;
      }
      seenLang = true;
      continue;
    }

    if (INSTALLER_BOOL_FLAGS.has(tok.value)) {
      continue;
    }

    return null;
  }

  if (pkgPath === null || !hasTargetRoot) {
    return null;
  }

  return {
    kind: 'mac_installer_pkg',
    command: trimmed,
    pkgPath,
    target: '/',
  };
}

/**
 * Parse a Bash command against the strict macOS admin-approval allowlist.
 * Returns null if the command is not an allowlisted single install command.
 */
export function parseAdminApprovalCommand(command: string): ParsedAdminApprovalCommand | null {
  if (typeof command !== 'string' || hasControlCharacter(command)) {
    return null;
  }

  const trimmed = trimAsciiSpaces(command);
  const tokens = tokenizeStrictSingleCommand(trimmed);
  if (!tokens) {
    return null;
  }

  return parseBrewCaskCommand(trimmed, tokens) ?? parseInstallerCommand(trimmed, tokens);
}

/**
 * Validate a command against the privileged execution policy.
 */
export function validateAdminApprovalCommand(command: string): AdminApprovalValidationResult {
  const parsed = parseAdminApprovalCommand(command);
  if (!parsed) {
    return {
      allowed: false,
      reason: POLICY_REJECTION_REASON,
    };
  }
  return {
    allowed: true,
    parsed,
  };
}

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Wrap a single-line command for macOS administrator authorization via osascript.
 *
 * Uses a static AppleScript entrypoint (`on run argv`) and passes the command
 * as a POSIX single-quoted CLI argument after `--`, avoiding both outer-shell
 * single-quote breakout and AppleScript string-literal escaping pitfalls.
 */
export function wrapCommandForMacAdminPrompt(command: string): string {
  if (typeof command !== 'string' || hasControlCharacter(command)) {
    throw new Error('Admin prompt command must not contain control characters or newlines');
  }
  const trimmed = trimAsciiSpaces(command);
  if (!trimmed) {
    throw new Error('Admin prompt command must not be empty');
  }

  return (
    "osascript -e 'on run argv' " +
    "-e 'do shell script (item 1 of argv) with administrator privileges' " +
    "-e 'end run' -- " +
    quotePosixShellArg(trimmed)
  );
}
