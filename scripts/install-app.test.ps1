$ErrorActionPreference = 'Stop'

# Load only the parser so the test never runs the installer.
$script = [scriptblock]::Create((Get-Content "$PSScriptRoot/install-app.ps1" -Raw))
$parser = $script.Ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Get-YamlEntryForArch'
}, $true)
. ([scriptblock]::Create($parser.Extent.Text))

# Windows latest.yml published by electron-builder for 0.26.11.
$manifest = @'
version: 0.26.11
files:
  - url: Storyflow-x64.exe
    sha512: lQicbEqSAtfc7LL4Gql8+LE571p2WAYjqD5FgkF58pkdvlr0ISA/RnNmrLeGtn1WgxPm/5tAtTCCa5tyzkmvtw==
    size: 189367220
path: Storyflow-x64.exe
sha512: lQicbEqSAtfc7LL4Gql8+LE571p2WAYjqD5FgkF58pkdvlr0ISA/RnNmrLeGtn1WgxPm/5tAtTCCa5tyzkmvtw==
releaseDate: '2026-12-07T20:59:01.970Z'
'@

$entry = Get-YamlEntryForArch $manifest x64
if ($entry.url -cne 'Storyflow-x64.exe' -or $entry.size -ne 189367220 -or
    $entry.sha512 -cne 'lQicbEqSAtfc7LL4Gql8+LE571p2WAYjqD5FgkF58pkdvlr0ISA/RnNmrLeGtn1WgxPm/5tAtTCCa5tyzkmvtw==') {
    throw 'Expected the x64 installer and its SHA-512 and size'
}
if (Get-YamlEntryForArch $manifest x86) {
    throw 'An x86 host must not select the x64 installer'
}

$tagged = @'
files:
  - url: Storyflow-x64.exe
    sha512: first
    arch: arm64
  - url: custom.exe
    sha512: second
    arch: x64
path: Storyflow-x64.exe
sha512: first
'@
$entry = Get-YamlEntryForArch $tagged x64
if ($entry.url -cne 'custom.exe' -or $entry.sha512 -cne 'second') {
    throw 'Explicit architecture and per-file checksum must be respected'
}
