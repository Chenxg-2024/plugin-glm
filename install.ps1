param(
    [switch]$WriteMcp,
    [switch]$DryRun,
    [switch]$NonInteractive,
    [switch]$Yes
)

$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
. (Join-Path $Root 'scripts\lib\profile-default.ps1')
$CfgFile = Join-Path $Root 'config.json'
$Example = Join-Path $Root 'config.example.json'
$Pkg = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json

if (-not $DryRun) {
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\start.ps1') -GuardCheck -RequestMode install
    if ($LASTEXITCODE -eq 10) {
        Write-Host 'plugin-glm is running; stop it first: scripts\start.bat -stop' -ForegroundColor Red
        exit 2
    }
}

function Line([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ('[*] ' + $Text) }
function Ask-YesNo([string]$Question, [bool]$Default = $true) {
    if ($NonInteractive) { if ($Yes -or $WriteMcp) { return $true } else { return $false } }
    try {
        $hint = if ($Default) { '[Y/n]' } else { '[y/N]' }
        $answer = Read-Host ('  ' + $Question + ' ' + $hint)
        if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
        return ($answer -match '^(y|yes|1)$')
    } catch { return $Default }
}

Line '=========================================='
Line (' plugin-glm ' + [string]$Pkg.version + ' setup')
Line '=========================================='
Line ''

Step 'checking environment'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
    Write-Host '[ERROR] Node.js not found. Install Node 18+ first: https://nodejs.org/' -ForegroundColor Red
    exit 1
}
Step ('Node: ' + $node.Source)

$chromeInfo = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\lib\chrome.ps1') -Action status | ConvertFrom-Json
if (-not $chromeInfo.chrome) {
    Write-Host '[WARN] Chrome not found. Install Chrome or set chromePath in config.json.' -ForegroundColor Yellow
} else {
    Step ('Chrome: ' + $chromeInfo.chrome)
}

Step 'config.json'
if (-not (Test-Path -LiteralPath $CfgFile)) {
    if ($DryRun) {
        Step 'missing (would create from config.example.json)'
    } else {
        Copy-Item -LiteralPath $Example -Destination $CfgFile -Force
        Step 'created from config.example.json'
    }
} else {
    Step 'exists'
}
$profileInfo = $null
$profileArgs = @('--status')
if (-not $DryRun) { $profileArgs = @('--ensure', '--json') }
try {
    $rawProfile = & $node (Join-Path $Root 'scripts\profile.mjs') @profileArgs
    if ($LASTEXITCODE -eq 0 -and $rawProfile) { $profileInfo = $rawProfile | ConvertFrom-Json }
} catch { }
if (-not $profileInfo) {
    $profileDir = Get-DefaultChromeProfileDir
} else {
    $profileDir = [string]$profileInfo.profileDir
}
$profileSource = if ($profileInfo) { [string]$profileInfo.source } else { 'default' }
Step ('Chrome profile: ' + $profileDir + ' (source=' + $profileSource + ')')

if (-not $NonInteractive -and -not $DryRun) {
    $changeProfile = Ask-YesNo 'Change the Chrome profile now?' $false
    if ($changeProfile) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\start.ps1') -ProfileMenu
        try {
            $rawProfile = & $node (Join-Path $Root 'scripts\profile.mjs') '--ensure' '--json'
            if ($LASTEXITCODE -eq 0 -and $rawProfile) {
                $profileInfo = $rawProfile | ConvertFrom-Json
                $profileDir = [string]$profileInfo.profileDir
                $profileSource = [string]$profileInfo.source
            }
        } catch { }
        Step ('Chrome profile: ' + $profileDir + ' (source=' + $profileSource + ')')
    }
}

$installSkill = $true
if (-not $NonInteractive) {
    $installSkill = Ask-YesNo 'Install the OpenCode skill for plugin-glm?' $true
}
if ($installSkill) {
    if ($DryRun) {
        Step 'skill would be installed via scripts/install-skill.mjs'
    } else {
        $skillOut = & $node (Join-Path $Root 'scripts\install-skill.mjs')
        Step ('skill: ' + (@($skillOut) -join ';'))
    }
} else {
    Step 'skill skipped'
}

$explicitWriteMcp = $PSBoundParameters.ContainsKey('WriteMcp')
$writeMcp = [bool]$WriteMcp
if (-not $explicitWriteMcp -and $NonInteractive) { $writeMcp = [bool]$Yes }
if (-not $explicitWriteMcp -and -not $NonInteractive) {
    $writeMcp = Ask-YesNo 'Write the OpenCode MCP config now?' $true
}
if ($writeMcp) {
    if ($DryRun) {
        Step 'would write OpenCode MCP config (opencode.json)'
    } else {
        $mcpOut = & $node (Join-Path $Root 'scripts\install-mcp-config.mjs')
        Step ('MCP config: ' + (@($mcpOut) -join ';'))
        Step 'OpenCode MCP config written'
    }
} else {
    Step 'MCP config not written (rerun install.bat and choose Y, or use -WriteMcp)'
}

if (-not $DryRun) {
    Step 'MCP service is not started by the installer.'
    Step 'Next: start.bat -mcp (bound to that window) or start.bat -mcp-bg (background).'

    $startNow = $true
    if (-not $NonInteractive) {
        $startNow = Ask-YesNo 'Start Chrome now to sign in to chatglm.cn?' $true
    }
    if ($startNow) {
        Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', ('"' + (Join-Path $Root 'scripts\start.bat') + '" -visible')) -WindowStyle Normal
        Step 'started start.bat -visible; sign in, then close that window'
    }
}

Line ''
Line 'Done. Next:' -ForegroundColor Cyan
Line '  1. MCP service: start.bat -mcp (bound) or start.bat -mcp-bg (background).'
Line '  2. Sign in to chatglm.cn if Chrome opened.'
Line '  3. Restart OpenCode; tools connect to http://127.0.0.1:9030/mcp.'
Line '  4. AI can preheat silently with: scripts\start.bat -hidden'
if ($DryRun) { Line '(dry run: no files changed)' }
