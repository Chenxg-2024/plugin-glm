param(
    [switch]$WriteMcp,
    [switch]$DryRun,
    [switch]$NonInteractive,
    [switch]$Yes,
    [switch]$Managed,
    [string]$DataDir = ''
)

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath($PSScriptRoot)
$CfgFile = Join-Path $Root 'config.json'
$Example = Join-Path $Root 'config.example.json'
$Pkg = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$PkgVersion = [string]$Pkg.version

function Line([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ('[*] ' + $Text) }
function Warn([string]$Text) { Write-Host ('[WARN] ' + $Text) -ForegroundColor Yellow }
function Fail([string]$Text, [int]$Code = 1) { Write-Host ('[ERROR] ' + $Text) -ForegroundColor Red; exit $Code }

function Get-ProcessEnv([string]$Name) {
    try { return [string][Environment]::GetEnvironmentVariable($Name, 'Process') } catch { return '' }
}
function Full-Path([string]$p) {
    if (-not $p) { return '' }
    try { return ([System.IO.Path]::GetFullPath($p)).TrimEnd('\') } catch { return ([string]$p).TrimEnd('\') }
}
function Norm-Path([string]$p) {
    return (Full-Path $p).Replace('/', '\').ToLowerInvariant()
}
function Same-Path([string]$a, [string]$b) {
    return (Norm-Path $a) -eq (Norm-Path $b)
}
function Test-Under([string]$child, [string]$parent) {
    if (-not $child -or -not $parent) { return $false }
    $c = Norm-Path $child
    $p = Norm-Path $parent
    return ($c -eq $p) -or $c.StartsWith($p + '\')
}
function Is-Elevated {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $pr = New-Object Security.Principal.WindowsPrincipal($id)
        return $pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $true }
}
function Resolve-NodeExe {
    $cands = New-Object System.Collections.Generic.List[string]
    $envNode = Get-ProcessEnv 'AGENT_MEMORY_NODE'
    if ($envNode) { $cands.Add($envNode) }
    $cands.Add((Join-Path $Root 'runtime\win32-x64\node.exe'))
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $cands.Add([string]$cmd.Source) }
    foreach ($c in $cands) {
        if (-not $c) { continue }
        try {
            if (-not (Test-Path -LiteralPath $c -PathType Leaf)) { continue }
            $v = & $c -v 2>$null
            if ($LASTEXITCODE -eq 0 -and ([string]$v) -match '^v(\d+)\.' -and [int]$Matches[1] -ge 18) { return (Full-Path $c) }
        } catch { }
    }
    return ''
}
function Resolve-DataDir {
    if ($DataDir -and $DataDir.Trim()) { return (Full-Path $DataDir.Trim()) }
    foreach ($name in @('AGENT_MEMORY_DATA_DIR', 'AGENT_MEMORY_DIR')) {
        $v = Get-ProcessEnv $name
        if ($v -and $v.Trim()) { return (Full-Path $v.Trim()) }
    }
    $homeDir = Get-ProcessEnv 'USERPROFILE'
    if (-not $homeDir) { try { $homeDir = [Environment]::GetFolderPath('UserProfile') } catch { $homeDir = '' } }
    if (-not $homeDir) { $homeDir = [System.IO.Path]::GetTempPath() }
    return (Full-Path (Join-Path $homeDir '.agent-memory'))
}
function Ask-YesNo([string]$Question, [bool]$Default = $true) {
    if ($NonInteractive) { if ($Yes -or $WriteMcp) { return $true } else { return $false } }
    try {
        $hint = if ($Default) { '[Y/n]' } else { '[y/N]' }
        $answer = Read-Host ('  ' + $Question + ' ' + $hint)
        if ([string]::IsNullOrWhiteSpace($answer)) { return $Default }
        return ($answer -match '^(y|yes|1)$')
    } catch { return $Default }
}
function Try-ParseJson([string]$text) {
    if (-not $text) { return $null }
    try { return ($text | ConvertFrom-Json) } catch { }
    $i = $text.IndexOf('{')
    $j = $text.LastIndexOf('}')
    if ($i -ge 0 -and $j -gt $i) {
        try { return ($text.Substring($i, ($j - $i + 1)) | ConvertFrom-Json) } catch { }
    }
    return $null
}
function Semver-Ge([string]$got, [int]$minMajor, [int]$minMinor, [int]$minPatch) {
    $m = [regex]::Match([string]$got, '(\d+)\.(\d+)\.(\d+)')
    if (-not $m.Success) { return $false }
    $a = @([int]$m.Groups[1].Value, [int]$m.Groups[2].Value, [int]$m.Groups[3].Value)
    $b = @($minMajor, $minMinor, $minPatch)
    for ($i = 0; $i -lt 3; $i++) {
        if ($a[$i] -gt $b[$i]) { return $true }
        if ($a[$i] -lt $b[$i]) { return $false }
    }
    return $true
}

function Copy-TreeMerge([string]$SrcDir, [string]$DstDir) {
    New-Item -ItemType Directory -Force -Path $DstDir | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath $SrcDir -Force) {
        $dest = Join-Path $DstDir $item.Name
        if ($item.PSIsContainer) { Copy-TreeMerge $item.FullName $dest }
        else { Copy-Item -LiteralPath $item.FullName -Destination $dest -Force }
    }
}
function Get-McpPort {
    foreach ($f in @('config.json', 'config.example.json')) {
        $p = Join-Path $Root $f
        if (Test-Path -LiteralPath $p -PathType Leaf) {
            try {
                $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
                $n = [int]$j.mcpPort
                if ($n -gt 0 -and $n -lt 65536) { return $n }
            } catch { }
        }
    }
    return 9030
}
function Test-McpPortResponding([int]$Port) {
    try {
        $req = [System.Net.HttpWebRequest]::Create("http://127.0.0.1:$Port/health")
        $req.Method = 'GET'
        $req.Timeout = 800
        $req.ReadWriteTimeout = 800
        $req.Proxy = $null
        $resp = $req.GetResponse()
        try { $resp.Close() } catch { }
        return $true
    } catch [System.Net.WebException] {
        $r = $_.Exception.Response
        if ($r) { try { $r.Close() } catch { }; return $true }
        return $false
    } catch { return $false }
}

$DataDirFull = Resolve-DataDir
$PluginsRoot = Join-Path $DataDirFull 'mcp-plugins'
$TargetDir = Join-Path $PluginsRoot 'plugin-glm'
$CwdNow = ''
try { $CwdNow = [Environment]::CurrentDirectory } catch { }
$PluginRootEnv = Get-ProcessEnv 'AGENT_MEMORY_PLUGIN_ROOT'
$SelfManaged = (Test-Under $Root $TargetDir) -or (Test-Under $CwdNow $TargetDir) -or
    ($PluginRootEnv -and ((Same-Path $Root $PluginRootEnv) -or (Test-Under $Root $PluginRootEnv) -or (Test-Under $PluginRootEnv $Root)))
$ManagedEnv = ((Get-ProcessEnv 'AGENT_MEMORY_MANAGED_INSTALL') -eq '1') -or ((Get-ProcessEnv 'AGENT_MEMORY_INSTALL_CHILD') -eq '1') -or ((Get-ProcessEnv 'AGENT_MEMORY_MANAGED_RUN') -eq '1')
$IsManagedMode = [bool]$Managed -or $ManagedEnv -or [bool]$SelfManaged

Line '=========================================='
Line (' plugin-glm ' + $PkgVersion + ' setup')
Line '=========================================='
Line ''

$NodeExe = Resolve-NodeExe
if (-not $NodeExe) {
    Fail 'Node.js 18+ not found (checked AGENT_MEMORY_NODE, runtime\win32-x64\node.exe, PATH).' 1
}
Step ('Node: ' + $NodeExe)
Step ('Data dir: ' + $DataDirFull)
Step ('Target:   ' + $TargetDir)
Step ('Mode:     ' + $(if ($IsManagedMode) { 'managed' } else { 'standalone/preseed' }) + $(if ($DryRun) { ' (dry-run)' } else { '' }))
if ($SelfManaged -and -not ($Managed -or $ManagedEnv)) {
    Step 'detected self-managed plugin directory: host config/skill/ALM registration writes are skipped'
}

# -------- 受管模式：ALM 已负责复制/归档/注册/宿主/技能，这里只做自身 config.json 前置 --------
if ($IsManagedMode) {
    if (-not (Test-Path -LiteralPath $Example -PathType Leaf)) { Fail ('config.example.json missing: ' + $Example) 1 }
    if ($DryRun) {
        if (Test-Path -LiteralPath $CfgFile -PathType Leaf) { Step 'config.json exists (would keep)' } else { Step 'would create config.json from config.example.json' }
        $hpDry = Get-McpPort
        if (Test-McpPortResponding $hpDry) { Step ('WARN: port ' + $hpDry + ' is responding (legacy/other instance); real managed install would exit 43') }
        Step 'managed mode: no host config / skill / Chrome / ALM writes'
        Line '(dry run: no files changed)'
        exit 0
    }
    $healthPort = Get-McpPort
    if (Test-McpPortResponding $healthPort) {
        Write-Host ('[ERROR] legacy-plugin-running: port ' + $healthPort + ' is still responding; stop the old plugin-glm instance first (e.g. scripts\start.bat -stop).') -ForegroundColor Red
        exit 43
    }
    if (Test-Path -LiteralPath $CfgFile -PathType Leaf) {
        Step 'config.json exists (kept)'
    } else {
        Copy-Item -LiteralPath $Example -Destination $CfgFile -Force
        Step 'created config.json from config.example.json'
    }
    Line 'Done (managed).'
    exit 0
}

# -------- 独立/预置模式 --------
$elevated = Is-Elevated
if ($elevated) {
    if ($DryRun) {
        Warn 'elevated session: dry-run only; real install/delegation is refused (run as normal user)'
    } else {
        Fail 'refusing standalone install from an elevated session; run install.ps1 as the normal user (or install through agent-local-memory).' 5
    }
}

# Legacy source-dir guard (-GuardCheck -RequestMode install / exit 2) is superseded:
# preseed copies into a separate reserved target and never overwrites a running source tree;
# managed mode fails closed on port/identity conflicts (exit 43) instead.

# -------- 预置目标不得落在源目录树内部（防 Copy-TreeMerge 递归/磁盘写满） --------
foreach ($sub in @('scripts', 'programfiles')) {
    if (Test-Under $TargetDir (Join-Path $Root $sub)) {
        Write-Host ('[ERROR] target-inside-source: ' + $TargetDir) -ForegroundColor Red
        exit 6
    }
}
if ((Test-Under $TargetDir $Root) -and -not (Same-Path $TargetDir $Root)) {
    Write-Host ('[ERROR] target-inside-source: ' + $TargetDir) -ForegroundColor Red
    exit 6
}
$indPort = Get-McpPort
$indBusy = Test-McpPortResponding $indPort
if ($DryRun) {
    if ($indBusy) { Step ('WARN: port ' + $indPort + ' is responding (legacy/other instance); real standalone install would exit 43') }
} elseif ($indBusy) {
    Write-Host ('[ERROR] legacy-plugin-running: port ' + $indPort + ' is still responding; stop the old plugin-glm instance first (e.g. scripts\start.bat -stop).') -ForegroundColor Red
    exit 43
}

# -------- ALM 能力探测（版本 ≥ 1.5.13 且 capabilities 全 true 才委托） --------
$script:MemCmd = ''
$script:MemCli = ''
function Find-Alm {
    $memCmd = Join-Path (Join-Path $DataDirFull 'bin') 'memory.cmd'
    if (Test-Path -LiteralPath $memCmd -PathType Leaf) { $script:MemCmd = $memCmd; $script:MemCli = ''; return $true }
    $rt = Join-Path $DataDirFull 'runtime.json'
    if (Test-Path -LiteralPath $rt -PathType Leaf) {
        try {
            $j = Get-Content -LiteralPath $rt -Raw -Encoding UTF8 | ConvertFrom-Json
            $p = [string]$j.path
            if ($p) {
                $cli = Join-Path (Join-Path (Full-Path $p) 'engine') 'cli.mjs'
                if (Test-Path -LiteralPath $cli -PathType Leaf) { $script:MemCmd = ''; $script:MemCli = $cli; return $true }
            }
        } catch { }
    }
    return $false
}
function Invoke-Memory([string[]]$ArgList) {
    $job = $null
    try {
        $argJson = ConvertTo-Json -InputObject @($ArgList) -Compress
        $job = Start-Job -ScriptBlock {
            param($memCmd, $memCli, $nodeExe, $json)
            try {
                $items = @()
                if ($json) { $items = @(ConvertFrom-Json $json) }
                if ($memCmd) {
                    $out = & $memCmd @items 2>&1
                    $code = $LASTEXITCODE
                } else {
                    $out = & $nodeExe $memCli @items 2>&1
                    $code = $LASTEXITCODE
                }
                return @{ Code = [int]$code; Text = (@($out) -join "`n") }
            } catch {
                return @{ Code = 1; Text = ('memory invocation failed: ' + $_.Exception.Message) }
            }
        } -ArgumentList $script:MemCmd, $script:MemCli, $NodeExe, $argJson
        if (-not (Wait-Job -Job $job -Timeout 120)) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            return @{ Code = 124; Text = 'memory command timed out after 120s' }
        }
        $r = @(Receive-Job -Job $job -ErrorAction SilentlyContinue) | Select-Object -Last 1
        if ($r -and $null -ne $r.Code) { return @{ Code = [int]$r.Code; Text = [string]$r.Text } }
        return @{ Code = 1; Text = 'memory command returned no result' }
    } catch {
        return @{ Code = 1; Text = ('memory invocation failed: ' + $_.Exception.Message) }
    } finally {
        if ($job) { try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch { } }
    }
}
function Test-AlmCapable {
    if (-not (Find-Alm)) { return $false }
    $ver = Invoke-Memory @('--version')
    if ($ver.Code -ne 0) { return $false }
    if (-not (Semver-Ge $ver.Text 1 5 13)) { Step ('ALM found but version < 1.5.13: ' + ($ver.Text.Trim())); return $false }
    $capRes = Invoke-Memory @('mcp', 'capabilities', '--json', '--data-dir', $DataDirFull)
    if ($capRes.Code -ne 0) { Step 'ALM lacks mcp capabilities; not delegating'; return $false }
    $cap = Try-ParseJson $capRes.Text
    if (-not $cap -or -not $cap.features) { Step 'ALM capabilities unreadable; not delegating'; return $false }
    foreach ($f in @('managedInstaller', 'envMerge', 'stopBeforeUpgrade', 'runtimePaths', 'retentionOne', 'rollback', 'dryRun')) {
        if ($cap.features.$f -ne $true) { Step ('ALM capability missing/false: ' + $f); return $false }
    }
    return $true
}

if (Test-AlmCapable) {
    Step 'agent-local-memory 1.5.13+ detected with required capabilities; delegating managed install'
    $argList = @('mcp', 'install', '--data-dir', $DataDirFull, '--dir', $Root, '--agents', 'opencode', '--yes', '--force', '--json')
    if ($DryRun) { $argList += '--dry-run' }
    $res = Invoke-Memory $argList
    if ($res.Text) { Line $res.Text }
    if ($res.Code -ne 0) { exit $res.Code }
    exit 0
}

# -------- 降级预置：只写预留目录 + 安装文件 + config + .preseed.json，不写 ALM 骨架/注册表/锁/备份 --------
$allowedFiles = @('package.json', 'config.example.json', 'install.ps1', 'install.bat', 'README.md', 'mcp-plugin.json')
$allowedDirs = @('scripts', 'programfiles')
$preseedMarker = Join-Path $TargetDir '.preseed.json'

function Test-TargetReadyForPreseed {
    if (-not (Test-Path -LiteralPath $TargetDir)) { return $true }
    if (Same-Path $Root $TargetDir) { return $true }
    $entries = @(Get-ChildItem -LiteralPath $TargetDir -Force -ErrorAction SilentlyContinue)
    if ($entries.Count -eq 0) { return $true }
    if (Test-Path -LiteralPath $preseedMarker -PathType Leaf) { return $true }
    return $false
}

if (-not (Test-TargetReadyForPreseed)) {
    Fail ('target-exists-unmanaged: ' + $TargetDir + ' exists without .preseed.json; refusing to overwrite') 6
}

if ($DryRun) {
    Step ('would preset target: ' + $TargetDir)
    foreach ($f in $allowedFiles) {
        if (Test-Path -LiteralPath (Join-Path $Root $f) -PathType Leaf) { Step ('would copy ' + $f) }
    }
    foreach ($d in $allowedDirs) {
        if (Test-Path -LiteralPath (Join-Path $Root $d)) { Step ('would copy ' + $d + '\') }
    }
    Step 'would ensure target\config.json (from config.example.json, keep existing)'
    Step ('would write ' + $preseedMarker)
    $planSkill = if ($NonInteractive) { $true } else { Ask-YesNo 'Install the OpenCode skill for plugin-glm?' $true }
    if ($planSkill) { Step 'would install skill via scripts/install-skill.mjs' } else { Step 'skill skipped' }
    $explicitW = $PSBoundParameters.ContainsKey('WriteMcp')
    $planMcp = [bool]$WriteMcp
    if (-not $explicitW -and $NonInteractive) { $planMcp = [bool]$Yes }
    if (-not $explicitW -and -not $NonInteractive) { $planMcp = Ask-YesNo 'Write the OpenCode MCP config now?' $true }
    if ($planMcp) { Step 'would write OpenCode MCP config (opencode.json)' } else { Step 'MCP config not written (would skip)' }
    Step 'empty-shell preseed creates only target install files + config + marker, and does not write ALM skeleton/registry/backups/locks'
    Line '(dry run: no files changed)'
    exit 0
}

# Chrome 检查仅只读提示
try {
    $chromeInfo = & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts\lib\chrome.ps1') -Action status | ConvertFrom-Json
    if (-not $chromeInfo.chrome) { Warn 'Chrome not found. Install Chrome or set chromePath in config.json.' } else { Step ('Chrome: ' + $chromeInfo.chrome) }
} catch { Warn 'Chrome check skipped' }

New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
if (-not (Same-Path $Root $TargetDir)) {
    foreach ($f in $allowedFiles) {
        $src = Join-Path $Root $f
        if (Test-Path -LiteralPath $src -PathType Leaf) { Copy-Item -LiteralPath $src -Destination (Join-Path $TargetDir $f) -Force }
    }
    foreach ($d in $allowedDirs) {
        $srcDir = Join-Path $Root $d
        if (-not (Test-Path -LiteralPath $srcDir)) { continue }
        $dstDir = Join-Path $TargetDir $d
        Copy-TreeMerge $srcDir $dstDir
    }
    Step ('preseed files copied to ' + $TargetDir)
} else {
    Step 'source is the preseed target; files already in place'
}

$targetCfg = Join-Path $TargetDir 'config.json'
$targetExample = Join-Path $TargetDir 'config.example.json'
if (-not (Test-Path -LiteralPath $targetCfg -PathType Leaf)) {
    if (Test-Path -LiteralPath $targetExample -PathType Leaf) {
        Copy-Item -LiteralPath $targetExample -Destination $targetCfg -Force
        Step 'created target config.json from config.example.json'
    } else {
        Fail ('config.example.json missing in ' + $TargetDir) 1
    }
} else {
    Step 'target config.json exists (kept)'
}

$marker = [ordered]@{
    schema = 1
    reservedFor = 'agent-local-memory'
    pluginId = 'plugin-glm'
    version = $PkgVersion
    createdAt = (Get-Date).ToString('o')
    source = 'plugin-glm-installer'
}
$marker | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $preseedMarker -Encoding UTF8
Step ('preseed marker written: ' + $preseedMarker)

# 原有独立安装行为：安装 skill（默认）与写 OpenCode MCP 配置（按原参数/交互规则）
$installSkill = $true
if (-not $NonInteractive) { $installSkill = Ask-YesNo 'Install the OpenCode skill for plugin-glm?' $true }
if ($installSkill) {
    try {
        $skillOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-skill.mjs') 2>&1
        Step ('skill: ' + (@($skillOut) -join ';'))
    } catch { Warn ('skill install failed: ' + $_.Exception.Message) }
} else { Step 'skill skipped' }

$explicitWriteMcp = $PSBoundParameters.ContainsKey('WriteMcp')
$writeMcp = [bool]$WriteMcp
if (-not $explicitWriteMcp -and $NonInteractive) { $writeMcp = [bool]$Yes }
if (-not $explicitWriteMcp -and -not $NonInteractive) { $writeMcp = Ask-YesNo 'Write the OpenCode MCP config now?' $true }
if ($writeMcp) {
    try {
        $mcpOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-mcp-config.mjs') 2>&1
        Step ('MCP config: ' + (@($mcpOut) -join ';'))
    } catch { Warn ('MCP config write failed: ' + $_.Exception.Message) }
} else {
    Step 'MCP config not written (rerun install.bat and choose Y, or use -WriteMcp)'
}

Line ''
Line 'Done. Next:' -ForegroundColor Cyan
Line ('  1. Run from preseed target: ' + (Join-Path $TargetDir 'scripts\start.bat') + ' -visible (first sign-in) or -mcp-bg (background).')
Line ('  2. After agent-local-memory 1.5.13+ is available, adopt this reserved target via: memory mcp adopt --dir "' + $TargetDir + '" --agents opencode --yes')
Line '  3. Restart OpenCode after MCP config is written; tools connect to http://127.0.0.1:9030/mcp.'
exit 0
