#Requires -Version 7
<#
.SYNOPSIS
  Local release runner for LosslessCut-Patch: version bump, gate, squash and publish.

.DESCRIPTION
  Automates the release sequence documented in AGENTS.md:

    1. preflight: branch, clean tree, version and tag
    2. release notes check (bilingual sections, at least one bullet each)
    3. one release commit: package.json bump, versions/<version>.md, versions.json
    4. yarn ci and the local privacy gate
    5. push the development branch
    6. squash commit on the public main tip, verified byte-for-byte
    7. push the private squash backup, public main and the release trigger branch
    8. optional CI watch and release verification, plus a JSON report

  Nothing is pushed before the gate passes. No branch is reset or rewritten.
  Re-running after a failure resumes: a tree that is already bumped simply
  commits whatever release notes are still pending.

.PARAMETER Version
  Explicit release version, X.Y.Z-patch.N.M. Mutually exclusive with -Bump.

.PARAMETER Bump
  fix: increment the last number; feature: increment the series and reset the
  last number. Derived from package.json, so it needs a patch-format version.

.PARAMETER Headline
  Short phrase used in the squash commit subject.

.PARAMETER Message
  Full squash commit message; overrides -Headline.

.PARAMETER Watch
  After pushing, wait for the Windows release workflow and verify tag, release,
  asset names and the latest release.

.PARAMETER DryRun
  Validate and print the plan. Does not fetch, write, commit or push.

.EXAMPLE
  pwsh -NoProfile -File script/release-publish.ps1 -SelfTest

.EXAMPLE
  pwsh -NoProfile -File script/release-publish.ps1 -Bump fix -Headline "two fixes" -DryRun

.EXAMPLE
  pwsh -NoProfile -File script/release-publish.ps1 -Version 3.70.2-patch.0.2 -Headline "two fixes" -Watch
#>
[CmdletBinding()]
param(
    [string]$Version,
    [ValidateSet('fix', 'feature')][string]$Bump,
    [string]$Headline,
    [string]$Message,
    [string]$DevBranch = 'patch-cut-dev',
    [string]$PublicRemote = 'public',
    [string]$PublicBranch = 'main',
    [string]$TriggerBranch = 'squash-release',
    [string]$SquashBackupRemote = 'origin',
    [string]$SquashBackupBranch = 'squash-only',
    [string]$Config,
    [string]$ReportPath,
    [int]$RetryCount = 5,
    [switch]$DryRun,
    [switch]$NoPush,
    [switch]$SkipCi,
    [switch]$NoFetch,
    [switch]$Watch,
    [switch]$SelfTest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$script:tempFiles = @()
$script:cfg = @{}
$script:bound = $PSBoundParameters
$script:repoRoot = ''
$script:retryCount = [Math]::Max(1, $RetryCount)

# --- output -----------------------------------------------------------------

function Info([string]$text) { Write-Host "[release] $text" -ForegroundColor Cyan }
function Ok([string]$text) { Write-Host "[ok] $text" -ForegroundColor Green }
function Warn([string]$text) { Write-Host "[warn] $text" -ForegroundColor Yellow }

function Fail([string]$text) {
    Write-Host "[fail] $text" -ForegroundColor Red
    foreach ($path in $script:tempFiles) {
        Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    }
    exit 1
}

function New-TempFile([string]$label) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ('losslesscut-release-' + $label + '-' + [guid]::NewGuid().ToString('N') + '.txt')
    $script:tempFiles += $path
    return $path
}

# --- pure helpers (covered by -SelfTest) ------------------------------------

function Get-PatchVersionParts {
    param([string]$Text)
    $match = [regex]::Match($Text, '^(?<base>\d+\.\d+\.\d+)-patch\.(?<series>\d+)\.(?<fix>\d+)$')
    if (-not $match.Success) {
        throw "not a patch version: '$Text' (expected X.Y.Z-patch.N.M)"
    }
    return [pscustomobject]@{
        Base   = $match.Groups['base'].Value
        Series = [int]$match.Groups['series'].Value
        Fix    = [int]$match.Groups['fix'].Value
    }
}

function Compare-PatchVersion {
    param([string]$Left, [string]$Right)
    $a = Get-PatchVersionParts $Left
    $b = Get-PatchVersionParts $Right
    $leftBase = $a.Base.Split('.')
    $rightBase = $b.Base.Split('.')
    for ($i = 0; $i -lt 3; $i++) {
        $diff = [int]$leftBase[$i] - [int]$rightBase[$i]
        if ($diff -ne 0) { return [Math]::Sign($diff) }
    }
    if ($a.Series -ne $b.Series) { return [Math]::Sign($a.Series - $b.Series) }
    return [Math]::Sign($a.Fix - $b.Fix)
}

function Get-NextPatchVersion {
    param([string]$Current, [string]$Kind)
    $parts = Get-PatchVersionParts $Current
    if ($Kind -eq 'fix') {
        return "$($parts.Base)-patch.$($parts.Series).$($parts.Fix + 1)"
    }
    return "$($parts.Base)-patch.$($parts.Series + 1).0"
}

function Format-Template {
    param([string]$Template, [hashtable]$Values)
    $text = $Template
    foreach ($key in $Values.Keys) {
        $text = $text.Replace('{' + $key + '}', [string]$Values[$key])
    }
    return $text
}

function Get-NotesRelativePath([string]$TargetVersion) {
    return "versions/$TargetVersion.md"
}

function Get-SectionLines {
    param([string[]]$Lines, [string]$Header)
    $start = -1
    for ($i = 0; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i].Trim() -eq $Header) { $start = $i; break }
    }
    if ($start -lt 0) { return $null }
    $section = @()
    for ($i = $start + 1; $i -lt $Lines.Count; $i++) {
        if ($Lines[$i].StartsWith('## ')) { break }
        $section += $Lines[$i]
    }
    return ,$section
}

function Assert-NotesContent {
    param([string[]]$Lines)
    foreach ($header in @('## English', '## 中文')) {
        $section = Get-SectionLines -Lines $Lines -Header $header
        if ($null -eq $section) {
            throw "release notes are missing the '$header' section"
        }
        $bullets = @($section | Where-Object { $_ -match '^\s*-\s+\S' })
        if ($bullets.Count -eq 0) {
            throw "the '$header' section has no bullet entries"
        }
    }
}

function Get-FlaggedPaths {
    param([string[]]$Lines)
    $paths = @()
    foreach ($line in $Lines) {
        $match = [regex]::Match([string]$line, '^FAIL: local path at (.+?):\d+:')
        if ($match.Success) { $paths += $match.Groups[1].Value }
    }
    return ,@($paths | Sort-Object -Unique)
}

function Test-RemoteUrl([string]$Url) {
    return ($Url -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://[^/@]*:[^/@]*@')
}

function Get-RepoSlug([string]$Url) {
    if ($Url -match 'github\.com[:/](?<slug>[^/]+/[^/]+?)(?:\.git)?$') {
        return $Matches['slug']
    }
    return ''
}

function Get-SettingValue {
    param(
        [bool]$CliBound,
        $CliValue,
        [hashtable]$ConfigValues,
        [string]$Key,
        $Default
    )
    if ($CliBound) { return $CliValue }
    if ($ConfigValues.ContainsKey($Key) -and $null -ne $ConfigValues[$Key]) {
        return $ConfigValues[$Key]
    }
    return $Default
}

# --- native helpers ---------------------------------------------------------

function Invoke-Native {
    param([string]$Exe, [string[]]$Argv)
    $output = & $Exe @Argv 2>&1
    $code = $LASTEXITCODE
    if ($code -ne 0) {
        $detail = (($output | Out-String).Trim())
        if ($detail.Length -gt 800) { $detail = $detail.Substring($detail.Length - 800) }
        throw "$Exe $($Argv -join ' ') exited with $code`n$detail"
    }
    return $output
}

function Invoke-Git {
    param([string[]]$Argv)
    return Invoke-Native 'git' $Argv
}

function Get-GitText {
    param([string[]]$Argv)
    return ((Invoke-Git $Argv) -join "`n").Trim()
}

function Get-Json {
    param([string]$Exe, [string[]]$Argv)
    $raw = (Invoke-Native $Exe $Argv) -join "`n"
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return $raw | ConvertFrom-Json
}

function Invoke-WithRetry {
    param(
        [string]$What,
        [scriptblock]$Action,
        [int]$Attempts = $script:retryCount
    )
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        try {
            return & $Action
        } catch {
            if ($attempt -ge $Attempts) {
                throw "$What failed after $Attempts attempt(s): $($_.Exception.Message)"
            }
            $delay = [Math]::Min(30, 2 * $attempt)
            Warn "$What failed ($($_.Exception.Message)); retrying in ${delay}s ($attempt/$Attempts)"
            Start-Sleep -Seconds $delay
        }
    }
}

function Sync-Remote([string]$Remote) {
    Invoke-WithRetry "fetch $Remote" { Invoke-Git @('fetch', $Remote, '--prune', '--no-tags') } | Out-Null
}

function Get-RemoteHead {
    param([string]$Remote, [string]$Branch)
    $line = Invoke-WithRetry "ls-remote $Remote $Branch" {
        Invoke-Git @('ls-remote', '--heads', $Remote, "refs/heads/$Branch")
    }
    $rows = @($line | Where-Object { $_ })
    if ($rows.Count -eq 0) { return '' }
    return ([string]$rows[0]).Split()[0]
}

function Get-RemoteTag {
    param([string]$Remote, [string]$Tag)
    $line = Invoke-WithRetry "ls-remote $Remote $Tag" {
        Invoke-Git @('ls-remote', '--tags', $Remote, "refs/tags/$Tag")
    }
    $rows = @($line | Where-Object { $_ })
    if ($rows.Count -eq 0) { return '' }
    return ([string]$rows[0]).Split()[0]
}

function Get-WorktreeChanges {
    $items = @()
    $items += @(Invoke-Git @('diff', '--name-only'))
    $items += @(Invoke-Git @('diff', '--cached', '--name-only'))
    $items += @(Invoke-Git @('ls-files', '--others', '--exclude-standard'))
    return @($items | Where-Object { $_ } | ForEach-Object {
            ([string]$_).Replace('\', '/').Trim('"')
        } | Sort-Object -Unique)
}

function Get-StagedChanges {
    $items = @(Invoke-Git @('diff', '--cached', '--name-only'))
    return @($items | Where-Object { $_ } | ForEach-Object {
            ([string]$_).Replace('\', '/').Trim('"')
        } | Sort-Object -Unique)
}

# A push whose connection drops after the server applied the update reports a
# failure. Verify the remote before retrying, so a successful push is not
# pushed twice (and a lease is not rejected as stale).
function Push-Ref {
    param(
        [string]$Remote,
        [string]$Refspec,
        [string[]]$Extra = @(),
        [string]$ExpectedBranch = '',
        [string]$ExpectedSha = ''
    )
    try {
        Invoke-WithRetry "push $Remote $Refspec" {
            Invoke-Git (@('push') + $Extra + @($Remote, $Refspec))
        } | Out-Null
    } catch {
        if ($ExpectedBranch -and $ExpectedSha) {
            $head = Get-RemoteHead $Remote $ExpectedBranch
            if ($head -eq $ExpectedSha) {
                Ok "$Remote/$ExpectedBranch already at $ExpectedSha despite the push error"
                return
            }
        }
        throw
    }
}

function Invoke-PrivacyGate {
    param([string[]]$Argv)
    $gatePath = Join-Path $script:repoRoot 'script/check-local-paths.ps1'
    $output = & pwsh -NoProfile -ExecutionPolicy Bypass -File $gatePath @Argv 2>&1
    return [pscustomobject]@{
        ExitCode = $LASTEXITCODE
        Lines    = @($output | ForEach-Object { [string]$_ })
    }
}

# --- self test --------------------------------------------------------------

function Invoke-SelfTest {
    $script:stCases = 0
    $script:stFailed = 0

    function Check([string]$Name, [scriptblock]$Body) {
        $script:stCases++
        try {
            & $Body
            Write-Host "[PASS] $Name" -ForegroundColor Green
        } catch {
            $script:stFailed++
            Write-Host "[FAIL] $Name : $($_.Exception.Message)" -ForegroundColor Red
        }
    }

    Check 'patch version comparison' {
        if ((Compare-PatchVersion '3.70.2-patch.0.2' '3.70.2-patch.0.1') -ne 1) { throw 'fix number' }
        if ((Compare-PatchVersion '3.70.2-patch.1.0' '3.70.2-patch.0.9') -ne 1) { throw 'series number' }
        if ((Compare-PatchVersion '3.71.0-patch.0.0' '3.70.2-patch.9.9') -ne 1) { throw 'base version' }
        if ((Compare-PatchVersion '3.70.2-patch.0.2' '3.70.2-patch.0.2') -ne 0) { throw 'equal versions' }
    }
    Check 'next patch version' {
        if ((Get-NextPatchVersion '3.70.2-patch.0.1' 'fix') -ne '3.70.2-patch.0.2') { throw 'fix bump' }
        if ((Get-NextPatchVersion '3.70.2-patch.0.9' 'feature') -ne '3.70.2-patch.1.0') { throw 'feature bump' }
    }
    Check 'notes path' {
        if ((Get-NotesRelativePath '1.2.3-patch.0.4') -ne 'versions/1.2.3-patch.0.4.md') { throw 'path' }
    }
    Check 'notes validation accepts bilingual bullets' {
        Assert-NotesContent @('## English', '', '- a', '', '## 中文', '', '- b')
    }
    Check 'notes validation rejects a missing section' {
        $failed = $false
        try { Assert-NotesContent @('## English', '', '- a') } catch { $failed = $true }
        if (-not $failed) { throw 'missing 中文 section accepted' }
    }
    Check 'notes validation rejects an empty section' {
        $failed = $false
        try { Assert-NotesContent @('## English', '', '## 中文', '', '- b') } catch { $failed = $true }
        if (-not $failed) { throw 'empty English section accepted' }
    }
    Check 'flagged path parsing' {
        $paths = Get-FlaggedPaths @(
            'FAIL: local path at src/renderer/src/test/fixtures/otio.ts:300: sample',
            'FAIL: local path at src/renderer/src/test/fixtures/otio.ts:344: sample',
            'FAIL: 206 local or private item(s) would be committed'
        )
        if ($paths.Count -ne 1) { throw "count $($paths.Count)" }
        if ($paths[0] -ne 'src/renderer/src/test/fixtures/otio.ts') { throw $paths[0] }
    }
    Check 'github slug parsing' {
        if ((Get-RepoSlug 'https://github.com/acme/app.git') -ne 'acme/app') { throw 'https' }
        if ((Get-RepoSlug 'https://github.com/acme/app') -ne 'acme/app') { throw 'https without .git' }
        if ((Get-RepoSlug 'git@github.com:acme/app.git') -ne 'acme/app') { throw 'ssh' }
        if ((Get-RepoSlug 'https://example.test/acme/app.git') -ne '') { throw 'non github accepted' }
    }
    Check 'credential URLs are rejected' {
        if (-not (Test-RemoteUrl 'https://github.com/acme/app.git')) { throw 'plain URL rejected' }
        $credentialUrl = 'https://' + 'user' + ':' + 'pass' + '@github.com/acme/app.git'
        if (Test-RemoteUrl $credentialUrl) { throw 'credential URL accepted' }
    }
    Check 'template replacement' {
        $text = Format-Template 'feat: {version} - {headline}' @{ version = '9.9.9'; headline = 'x' }
        if ($text -ne 'feat: 9.9.9 - x') { throw $text }
    }
    Check 'setting precedence' {
        if ((Get-SettingValue $true 'cli' @{ key = 'cfg' } 'key' 'def') -ne 'cli') { throw 'cli' }
        if ((Get-SettingValue $false 'cli' @{ key = 'cfg' } 'key' 'def') -ne 'cfg') { throw 'config' }
        if ((Get-SettingValue $false 'cli' @{} 'key' 'def') -ne 'def') { throw 'default' }
    }

    Write-Host ''
    if ($script:stFailed -gt 0) {
        Write-Host "[self-test] $($script:stFailed) of $($script:stCases) case(s) failed" -ForegroundColor Red
        return 1
    }
    Write-Host "[self-test] all $($script:stCases) case(s) passed" -ForegroundColor Green
    return 0
}

if ($SelfTest) {
    exit (Invoke-SelfTest)
}

# --- configuration ----------------------------------------------------------

function Read-Config {
    param([string]$Path)
    $values = @{}
    if (-not $Path) { return $values }
    if (-not (Test-Path -LiteralPath $Path)) { Fail "config file not found: $Path" }
    $raw = Get-Content -LiteralPath $Path -Raw -Encoding utf8
    if ([string]::IsNullOrWhiteSpace($raw)) { Fail "config file is empty: $Path" }
    $json = $raw | ConvertFrom-Json
    $known = @(
        'devBranch', 'publicRemote', 'publicBranch', 'triggerBranch',
        'squashBackupRemote', 'squashBackupBranch', 'reportPath', 'retryCount', 'watch'
    )
    foreach ($property in $json.PSObject.Properties) {
        if ($known -notcontains $property.Name) {
            Warn "unknown config key '$($property.Name)' ignored"
        } else {
            $values[$property.Name] = $property.Value
        }
    }
    return $values
}

function Resolve-Setting {
    param([string]$CliName, $CliValue, [string]$Key, $Default)
    return Get-SettingValue -CliBound $script:bound.ContainsKey($CliName) -CliValue $CliValue `
        -ConfigValues $script:cfg -Key $Key -Default $Default
}

# --- main -------------------------------------------------------------------

$script:repoRoot = Get-GitText @('rev-parse', '--show-toplevel')
if (-not $script:repoRoot) { Fail 'not inside a git repository' }
Set-Location -LiteralPath $script:repoRoot
Info "repository: $script:repoRoot"

if ($Config) {
    $configPath = $Config
    if (-not [IO.Path]::IsPathRooted($configPath)) { $configPath = Join-Path $script:repoRoot $configPath }
    $script:cfg = Read-Config $configPath
    Info "config: $configPath"
}

$DevBranch = Resolve-Setting 'DevBranch' $DevBranch 'devBranch' 'patch-cut-dev'
$PublicRemote = Resolve-Setting 'PublicRemote' $PublicRemote 'publicRemote' 'public'
$PublicBranch = Resolve-Setting 'PublicBranch' $PublicBranch 'publicBranch' 'main'
$TriggerBranch = Resolve-Setting 'TriggerBranch' $TriggerBranch 'triggerBranch' 'squash-release'
$SquashBackupRemote = Resolve-Setting 'SquashBackupRemote' $SquashBackupRemote 'squashBackupRemote' 'origin'
$SquashBackupBranch = Resolve-Setting 'SquashBackupBranch' $SquashBackupBranch 'squashBackupBranch' 'squash-only'
$ReportPath = Resolve-Setting 'ReportPath' $ReportPath 'reportPath' ''
$retryFromConfig = Resolve-Setting 'RetryCount' $RetryCount 'retryCount' $RetryCount
$script:retryCount = [Math]::Max(1, [int]$retryFromConfig)
$WatchEnabled = [bool](Resolve-Setting 'Watch' ([bool]$Watch) 'watch' $false)

# 1. repository preflight
$currentBranch = Get-GitText @('rev-parse', '--abbrev-ref', 'HEAD')
if ($currentBranch -eq 'HEAD') { Fail 'detached HEAD; check out the release branch first' }
if ($currentBranch -ne $DevBranch) {
    Fail "on '$currentBranch', expected the release branch '$DevBranch'"
}

# 2. version
$pkgPath = Join-Path $script:repoRoot 'package.json'
if (-not (Test-Path -LiteralPath $pkgPath)) { Fail 'package.json not found' }
$pkgText = [IO.File]::ReadAllText($pkgPath)
$versionPattern = '(?m)^  "version":\s*"([^"]+)"'
if ([regex]::Matches($pkgText, $versionPattern).Count -ne 1) {
    Fail 'package.json must have exactly one top-level "version" line'
}
$currentVersion = [regex]::Match($pkgText, $versionPattern).Groups[1].Value

if ($Version -and $Bump) { Fail '-Version and -Bump are mutually exclusive' }
if (-not $Version -and -not $Bump) { Fail 'pass -Version X.Y.Z-patch.N.M, or -Bump fix|feature' }

if ($Version) {
    $targetVersion = $Version
} else {
    if ($currentVersion -notmatch '^\d+\.\d+\.\d+-patch\.\d+\.\d+$') {
        Fail "cannot derive a patch version from '$currentVersion'; pass -Version"
    }
    $targetVersion = Get-NextPatchVersion $currentVersion $Bump
}

if ($targetVersion -notmatch '^\d+\.\d+\.\d+-patch\.\d+\.\d+$') {
    Fail "Version must look like X.Y.Z-patch.N.M, got '$targetVersion'"
}

$versionOrder = 0
if ($currentVersion -match '^\d+\.\d+\.\d+-patch\.\d+\.\d+$') {
    $versionOrder = Compare-PatchVersion $targetVersion $currentVersion
}
if ($versionOrder -lt 0) {
    Fail "target version '$targetVersion' is lower than package.json '$currentVersion'"
}
$isResume = ($currentVersion -eq $targetVersion)
if ($isResume) { Warn "package.json is already at $targetVersion; continuing as a resumed release" }
Info "version: $currentVersion -> $targetVersion"

# 3. release notes
$notesRel = Get-NotesRelativePath $targetVersion
$notesAbs = Join-Path $script:repoRoot $notesRel
if (-not (Test-Path -LiteralPath $notesAbs)) {
    Fail "release notes not found: $notesRel (write them before releasing)"
}
$notesLines = @(Get-Content -LiteralPath $notesAbs -Encoding utf8)
try {
    Assert-NotesContent -Lines $notesLines
} catch {
    Fail "$notesRel is not a valid release notes file: $($_.Exception.Message)"
}
$notesBullets = @(Get-Content -LiteralPath $notesAbs -Encoding utf8 | Where-Object { $_ -match '^\s*-\s+\S' })
Ok "$notesRel valid ($($notesBullets.Count) bullet(s))"

# 4. working tree
$allowedPaths = @('package.json', $notesRel, 'src/renderer/src/versions.json')
$changed = Get-WorktreeChanges
$blocked = @($changed | Where-Object { $allowedPaths -notcontains $_ })
if ($blocked.Count -gt 0) {
    Fail ("unrelated working-tree changes: {0}. Commit or set them aside first." -f (($blocked | Select-Object -First 8) -join ', '))
}
$staged = Get-StagedChanges
$stagedBlocked = @($staged | Where-Object { $allowedPaths -notcontains $_ })
if ($stagedBlocked.Count -gt 0) {
    Fail ("unrelated staged changes: {0}. Unstage them first." -f (($stagedBlocked | Select-Object -First 8) -join ', '))
}

# 5. remotes and remote state
foreach ($remoteName in @($PublicRemote, $SquashBackupRemote)) {
    $remoteNames = @(Invoke-Git @('remote'))
    if ($remoteNames -notcontains $remoteName) {
        Fail "git remote '$remoteName' does not exist; add it before releasing"
    }
    $remoteUrl = Get-GitText @('remote', 'get-url', $remoteName)
    if (-not (Test-RemoteUrl $remoteUrl)) {
        Fail "remote '$remoteName' embeds credentials in its URL; use a credential helper"
    }
}

$devHead = Get-GitText @('rev-parse', 'HEAD')
$publicTip = ''
$triggerTip = ''
$emptyBaseline = $false
$tagName = "v$targetVersion"

if ($DryRun) {
    Warn 'dry run: skipping fetch, remote tag lookup and public tip checks'
} else {
    if (-not $NoFetch) {
        Sync-Remote $SquashBackupRemote
        Sync-Remote $PublicRemote
    }

    $originTip = Get-RemoteHead $SquashBackupRemote $DevBranch
    if ($originTip -and $originTip -ne $devHead) {
        Fail "$SquashBackupRemote/$DevBranch is $originTip, local HEAD is $devHead; pull or push first"
    }

    $publicTip = Get-RemoteHead $PublicRemote $PublicBranch
    if (-not $publicTip) { Fail "$PublicRemote/$PublicBranch does not exist" }
    try {
        Invoke-Git @('cat-file', '-e', "${publicTip}^{commit}") | Out-Null
    } catch {
        Fail "public tip $publicTip is not present locally; run without -NoFetch"
    }
    Ok "$PublicRemote/$PublicBranch = $publicTip"

    $triggerTip = Get-RemoteHead $PublicRemote $TriggerBranch
    if ($triggerTip -and $triggerTip -ne $publicTip) {
        Fail "$PublicRemote/$TriggerBranch ($triggerTip) differs from $PublicRemote/$PublicBranch ($publicTip)"
    }
    if (-not $triggerTip) {
        $treeFiles = @(Invoke-Git @('ls-tree', '-r', '--name-only', $publicTip))
        if ($treeFiles.Count -ne 0) {
            Fail "$PublicRemote/$TriggerBranch is missing; create it before releasing"
        }
        Warn "$PublicRemote/$TriggerBranch is missing on an empty baseline; it will be created"
    }

    $existingTag = Get-RemoteTag $PublicRemote $tagName
    if ($existingTag) { Fail "tag $tagName already exists on $PublicRemote; pick the next version" }

    $emptyBaseline = (@(Invoke-Git @('ls-tree', '-r', '--name-only', $publicTip)).Count -eq 0)
    if ($emptyBaseline) { Warn 'public baseline is an empty tree; the privacy gate bootstrap rule may apply' }

    if ($WatchEnabled) {
        try {
            Invoke-Native 'gh' @('auth', 'status') | Out-Null
        } catch {
            Fail '-Watch needs an authenticated gh CLI (gh auth status failed)'
        }
    }
}

if ($DryRun) {
    $preview = [ordered]@{
        version        = $targetVersion
        currentVersion = $currentVersion
        notes          = $notesRel
        devBranch      = $DevBranch
        publicRemote   = $PublicRemote
        publicBranch   = $PublicBranch
        triggerBranch  = $TriggerBranch
        backupBranch   = "$SquashBackupRemote/$SquashBackupBranch"
        tag            = $tagName
        pending        = $changed
        dryRun         = $true
    }
    Write-Host ''
    $preview | ConvertTo-Json -Depth 4
    Ok 'dry run complete; nothing was fetched, written or pushed'
    exit 0
}

# 6. release commit
if (-not $isResume) {
    $match = [regex]::Match($pkgText, $versionPattern)
    $newText = $pkgText.Remove($match.Groups[1].Index, $match.Groups[1].Length).Insert($match.Groups[1].Index, $targetVersion)
    [IO.File]::WriteAllText($pkgPath, $newText, [Text.UTF8Encoding]::new($false))
    Ok "package.json -> $targetVersion"
}

Info 'generating versions.json'
Invoke-Native 'node' @('script/generateVersions.ts') | Out-Null
Ok 'versions.json generated'

if ($SkipCi) {
    Warn 'skipping yarn ci (-SkipCi)'
} else {
    $ciDir = Join-Path $script:repoRoot 'ai-tmp'
    if (-not (Test-Path -LiteralPath $ciDir)) { New-Item -ItemType Directory -Path $ciDir -Force | Out-Null }
    $ciLog = Join-Path $ciDir 'release-ci.log'
    $ciPassed = $false
    for ($attempt = 1; $attempt -le 2; $attempt++) {
        Info "running yarn ci (attempt $attempt)"
        $ciOutput = & yarn ci 2>&1 | Tee-Object -FilePath $ciLog
        if ($LASTEXITCODE -eq 0) { $ciPassed = $true; break }
        $ciText = ($ciOutput | Out-String)
        if ($attempt -eq 1 -and $ciText -match 'timed out in \d+ms|Test timed out') {
            Warn 'yarn ci hit a test timeout; retrying once with warm caches'
            continue
        }
        Fail "yarn ci failed (exit $LASTEXITCODE); log: $ciLog"
    }
    if (-not $ciPassed) { Fail "yarn ci failed; log: $ciLog" }
    Ok 'yarn ci passed'
}

$changedAfterCi = Get-WorktreeChanges
$unexpected = @($changedAfterCi | Where-Object { $allowedPaths -notcontains $_ })
if ($unexpected.Count -gt 0) {
    Fail ("yarn ci or the bump left unexpected changes: {0}" -f (($unexpected | Select-Object -First 8) -join ', '))
}

$stagePaths = @($allowedPaths | Where-Object { Test-Path -LiteralPath $_ })
Invoke-Git (@('add', '--') + $stagePaths) | Out-Null

$gate = Invoke-PrivacyGate @()
if ($gate.ExitCode -ne 0) {
    Fail ("privacy gate rejected the release commit: {0}" -f ($gate.Lines -join ' | '))
}
Ok 'privacy gate passed for the release commit'

& git diff --cached --quiet
$hasStaged = ($LASTEXITCODE -ne 0)
if ($hasStaged) {
    Invoke-Git @('commit', '-m', "chore(release): $targetVersion") | Out-Null
} else {
    Warn 'nothing to commit; continuing with the current HEAD'
}

$releaseSha = Get-GitText @('rev-parse', 'HEAD')
$releaseTree = Get-GitText @('rev-parse', 'HEAD^{tree}')
$treeVersion = [regex]::Match((Get-GitText @('show', "${releaseSha}:package.json")), $versionPattern).Groups[1].Value
if ($treeVersion -ne $targetVersion) {
    Fail "release commit has package.json $treeVersion, expected $targetVersion"
}
Ok "release commit $($releaseSha.Substring(0, 12))"

# 7. development branch push
if ($NoPush) {
    Warn '-NoPush: stopping before the development branch push'
    Info "release commit: $releaseSha"
    exit 0
}

Info "pushing $DevBranch to $SquashBackupRemote"
Push-Ref -Remote $SquashBackupRemote -Refspec $DevBranch -ExpectedBranch $DevBranch -ExpectedSha $releaseSha
$devRemote = Get-RemoteHead $SquashBackupRemote $DevBranch
if ($devRemote -ne $releaseSha) {
    Fail "$SquashBackupRemote/$DevBranch is $devRemote after the push, expected $releaseSha"
}
Ok "$SquashBackupRemote/$DevBranch = $releaseSha"

# 8. squash commit on the public tip
$squashMessage = $Message
if (-not $squashMessage) {
    if (-not $Headline) { Fail 'pass -Headline (or -Message) for the squash commit subject' }
    $squashMessage = "feat: $targetVersion - $Headline"
}
$messageFile = New-TempFile 'message'
[IO.File]::WriteAllText($messageFile, $squashMessage, [Text.UTF8Encoding]::new($false))
$squashSha = Get-GitText @('commit-tree', $releaseTree, '-p', $publicTip, '-F', $messageFile)
Invoke-Git @('branch', '-f', 'squash-only', $squashSha) | Out-Null
Invoke-Git @('branch', '-f', 'squash-release', $squashSha) | Out-Null

$squashParent = Get-GitText @('rev-parse', 'squash-release^')
$squashTree = Get-GitText @('rev-parse', 'squash-release^{tree}')
if ($squashParent -ne $publicTip) { Fail "squash parent is $squashParent, expected $publicTip" }
if ($squashTree -ne $releaseTree) { Fail "squash tree is $squashTree, expected $releaseTree" }
& git diff --quiet squash-release $releaseSha -- .
if ($LASTEXITCODE -ne 0) { Fail 'squash tree differs from the release tree' }
Ok "squash commit $($squashSha.Substring(0, 12)) (parent $($publicTip.Substring(0, 12)))"

# 9. private squash backup
$backupTip = Get-RemoteHead $SquashBackupRemote $SquashBackupBranch
$backupArgs = @()
if ($backupTip) { $backupArgs += '--force-with-lease' }
Push-Ref -Remote $SquashBackupRemote -Refspec "$($SquashBackupBranch):refs/heads/$($SquashBackupBranch)" `
    -Extra $backupArgs -ExpectedBranch $SquashBackupBranch -ExpectedSha $squashSha
$backupRemote = Get-RemoteHead $SquashBackupRemote $SquashBackupBranch
if ($backupRemote -ne $squashSha) {
    Fail "$SquashBackupRemote/$SquashBackupBranch is $backupRemote after the push, expected $squashSha"
}
Ok "$SquashBackupRemote/$SquashBackupBranch = $squashSha"

# 10. privacy gate for the public range
$pushExtra = @()
$range = "$publicTip..$squashSha"
$rangeGate = Invoke-PrivacyGate @('-Pushed', '-Range', $range)
if ($rangeGate.ExitCode -eq 0) {
    Ok 'privacy gate passed for the public push'
} elseif ($rangeGate.ExitCode -eq 2) {
    Fail 'privacy gate itself failed (exit 2); fix the checker before pushing'
} else {
    $flagged = @(Get-FlaggedPaths $rangeGate.Lines)
    if ($flagged.Count -eq 0) {
        Fail ("privacy gate rejected the public push: {0}" -f ($rangeGate.Lines -join ' | '))
    }
    if (-not $emptyBaseline) {
        Fail ("privacy gate rejected the public push: {0}" -f ($flagged -join ', '))
    }
    $outsideUpstream = @()
    foreach ($path in $flagged) {
        & git diff --quiet upstream/master -- $path
        if ($LASTEXITCODE -ne 0) { $outsideUpstream += $path }
    }
    if ($outsideUpstream.Count -gt 0) {
        Fail ("privacy gate flagged non-upstream paths: {0}" -f ($outsideUpstream -join ', '))
    }
    Warn "privacy gate only flagged upstream-identical files; using --no-verify for the bootstrap baseline"
    $pushExtra += '--no-verify'
}

# 11. public pushes
Info "pushing $PublicBranch to $PublicRemote"
Push-Ref -Remote $PublicRemote -Refspec "$($TriggerBranch):refs/heads/$($PublicBranch)" `
    -Extra $pushExtra -ExpectedBranch $PublicBranch -ExpectedSha $squashSha
$mainRemote = Get-RemoteHead $PublicRemote $PublicBranch
if ($mainRemote -ne $squashSha) {
    Fail "$PublicRemote/$PublicBranch is $mainRemote after the push, expected $squashSha"
}
Ok "$PublicRemote/$PublicBranch = $squashSha"

Info "pushing $TriggerBranch to $PublicRemote (triggers the release workflow)"
try {
    Push-Ref -Remote $PublicRemote -Refspec "$($TriggerBranch):refs/heads/$($TriggerBranch)" `
        -Extra $pushExtra -ExpectedBranch $TriggerBranch -ExpectedSha $squashSha
} catch {
    Warn "the trigger push failed; publish already contains the release tree."
    Warn "retry with: git push $PublicRemote $($TriggerBranch):refs/heads/$($TriggerBranch)"
    throw
}
$triggerRemote = Get-RemoteHead $PublicRemote $TriggerBranch
if ($triggerRemote -ne $squashSha) {
    Fail "$PublicRemote/$TriggerBranch is $triggerRemote after the push, expected $squashSha"
}
Ok "$PublicRemote/$TriggerBranch = $squashSha"

# 12. optional CI watch and release verification
$slug = Get-RepoSlug (Get-GitText @('remote', 'get-url', $PublicRemote))
$releaseUrl = if ($slug) { "https://github.com/$slug/releases/tag/$tagName" } else { '' }
$watchResult = 'not-run'

function Write-ReleaseReport {
    $path = $ReportPath
    if (-not $path) { $path = Join-Path $script:repoRoot "ai-tmp/release-$targetVersion.json" }
    if (-not [IO.Path]::IsPathRooted($path)) { $path = Join-Path $script:repoRoot $path }
    $dir = Split-Path -Parent $path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $report = [ordered]@{
        version       = $targetVersion
        tag           = $tagName
        devBranch     = $DevBranch
        releaseCommit = $releaseSha
        squashCommit  = $squashSha
        publicRemote  = $PublicRemote
        publicBranch  = $PublicBranch
        triggerBranch = $TriggerBranch
        publicTip     = $mainRemote
        releaseUrl    = $releaseUrl
        watch         = $watchResult
        timestamp     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }
    [IO.File]::WriteAllText($path, ($report | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false))
    Ok "report: $path"
}

function Wait-ReleaseRunId {
    param([string]$RepoSlug, [string]$Sha, [int]$Attempts = 60)
    for ($i = 1; $i -le $Attempts; $i++) {
        $runs = @(Get-Json 'gh' @(
                'run', 'list', '-R', $RepoSlug, '--limit', '30',
                '--json', 'databaseId,headSha,workflowName,status,conclusion'
            ))
        $match = $runs | Where-Object {
            $_.headSha -eq $Sha -and $_.workflowName -eq 'Release (Windows)'
        } | Select-Object -First 1
        if ($match) { return [string]$match.databaseId }
        Start-Sleep -Seconds 10
    }
    throw "no Release (Windows) run found for $($Sha.Substring(0, 12))"
}

function Get-ReleaseView {
    param([string]$RepoSlug, [string]$Tag)
    for ($i = 1; $i -le 30; $i++) {
        try {
            return Get-Json 'gh' @('release', 'view', $Tag, '-R', $RepoSlug, '--json', 'isDraft,isPrerelease,assets')
        } catch {
            Start-Sleep -Seconds 10
        }
    }
    throw "release $Tag did not appear"
}

function Assert-ReleaseAssets {
    param($Release, [string]$TargetVersion)
    if ($Release.isDraft -or $Release.isPrerelease) { throw 'release is a draft or a prerelease' }
    $expected = @(
        "LosslessCut-Patch-$TargetVersion-win-x64.7z",
        "LosslessCut-Patch-$TargetVersion-win-x64.zip",
        'SHA256SUMS.txt'
    )
    $names = @($Release.assets | ForEach-Object { $_.name })
    foreach ($name in $expected) {
        if ($names -notcontains $name) { throw "missing release asset: $name" }
    }
}

if ($WatchEnabled) {
    if (-not $slug) { Fail '-Watch needs a github.com public remote' }
    try {
        $runId = Wait-ReleaseRunId -RepoSlug $slug -Sha $squashSha
        Info "watching run $runId"
        Invoke-Native 'gh' @('run', 'watch', $runId, '-R', $slug, '--exit-status', '--interval', '20') | Out-Null

        $tagRemote = Get-RemoteTag $PublicRemote $tagName
        if ($tagRemote -ne $squashSha) { throw "tag $tagName is $tagRemote, expected $squashSha" }

        $release = Get-ReleaseView -RepoSlug $slug -Tag $tagName
        Assert-ReleaseAssets -Release $release -TargetVersion $targetVersion
        $latestTag = ((Invoke-Native 'gh' @('api', "repos/$slug/releases/latest", '--jq', '.tag_name')) -join '').Trim()
        if ($latestTag -ne $tagName) { throw "latest release is '$latestTag', expected '$tagName'" }
        $watchResult = 'passed'
        Ok "release verified: $releaseUrl"
    } catch {
        $watchResult = 'failed'
        if ($ReportPath) {
            Write-ReleaseReport
        }
        Warn "publish was pushed, but CI or verification failed: $($_.Exception.Message)"
        Warn "inspect: gh run list -R $slug --limit 5"
        Warn "retry (if the tag does not exist yet): gh workflow run 'Release (Windows)' --ref $TriggerBranch -R $slug"
        exit 1
    }
}

# 13. report and summary
Write-ReleaseReport

foreach ($path in $script:tempFiles) {
    Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
}
$script:tempFiles = @()

Write-Host ''
Write-Host '--- release summary ---' -ForegroundColor Cyan
Write-Host "  version        : $targetVersion"
Write-Host "  release commit : $releaseSha"
Write-Host "  squash commit  : $squashSha"
Write-Host "  $PublicRemote/$PublicBranch : $mainRemote"
Write-Host "  $PublicRemote/$TriggerBranch : $triggerRemote"
if ($releaseUrl) { Write-Host "  release page   : $releaseUrl" }
Write-Host ''

if ($watchResult -eq 'failed') { exit 1 }
Ok 'done'
