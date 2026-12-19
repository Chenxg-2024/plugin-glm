param(
    [switch]$WriteMcp,
    [switch]$DryRun,
    [switch]$NonInteractive,
    [switch]$Yes,
    [switch]$Managed,
    [switch]$SelfCheckOnly,
    [string]$DataDir = '',
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$Rest
)

$ErrorActionPreference = 'Stop'
$Root = [System.IO.Path]::GetFullPath($PSScriptRoot)
if (-not $Rest) { $Rest = @() }
$CfgFile = Join-Path $Root 'config.json'
$Example = Join-Path $Root 'config.example.json'
$Pkg = $null
try { $Pkg = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
$PkgVersion = if ($Pkg -and $Pkg.version) { [string]$Pkg.version } else { '' }

function Line([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ('[*] ' + $Text) }
function Warn([string]$Text) { Write-Host ('[WARN] ' + $Text) -ForegroundColor Yellow }
function Fail([string]$Text, [int]$Code = 1) { Write-Host ('[ERROR] ' + $Text) -ForegroundColor Red; exit $Code }
function FailSelfCheck([string]$ErrorCode, [int]$Code = 7, [string]$Detail = '') {
    if ($Detail) { Write-Host ('[ERROR] ' + $Detail) -ForegroundColor Red }
    $obj = [ordered]@{ ok = $false; stage = 'self-check'; errorCode = $ErrorCode; exitCode = [int]$Code; detail = [string]$Detail }
    Write-Host ($obj | ConvertTo-Json -Compress -Depth 4)
    # exit 43 用于端口/实例冲突；其余自检失败 exit 7（见 §5.7.4）
    exit $Code
}
function ParamFail([string]$Detail) { Write-Host ('[ERROR] ' + $Detail) -ForegroundColor Red; exit 2 }
function Show-Help {
    Line '用法：'
    Line '  install.ps1 -Managed -NonInteractive -Yes [-DataDir <dir>]        受管模式（ALM 调用；只初始化 target config.json）'
    Line '  install.ps1 -NonInteractive -Yes [-WriteMcp] [-DataDir <dir>]   独立安装：有可用 ALM 则委托，否则预置'
    Line '  install.ps1 -DryRun [-NonInteractive -Yes]                       预演（零写入）'
    Line '  install.ps1 -SelfCheckOnly                                       仅只读自检（退出 0/7）'
    Line '  install.ps1 -Managed -DryRun -NonInteractive -Yes                受管 dry-run（零写入）'
    Line '退出码：0 成功，1 写入失败回滚，2 参数错误，5 提权拒绝，6 目标非法，7 自检失败（零写入），8 安装后验证失败（独立模式不回滚），43 端口/实例冲突'
}
function Show-Menu {
    $self = $PSCommandPath
    $badCount = 0
    while ($true) {
        Line '=========================================='
        Line (' plugin-glm ' + $PkgVersion + ' setup')
        Line '=========================================='
        Line '1. 受管安装（仅由 ALM 调用；-Managed -NonInteractive -Yes）'
        Line '2. 独立安装（探测到可用 ALM 则委托，否则预置默认数据目录；-NonInteractive -Yes）'
        Line '3. 仅自检（-SelfCheckOnly，退出 0/7）'
        Line '4. 预演（不写入；-DryRun -NonInteractive -Yes）'
        Line '5. 帮助'
        Line '0. 退出'
        $ans = ''
        try { $ans = [string](Read-Host '请选择') } catch { $ans = '' }
        $a = $ans.Trim().ToLowerInvariant()
        if ($a -eq '0' -or $a -eq 'q') { Line '已退出'; return }
        if ($a -eq '5' -or $a -eq 'help') { Show-Help; continue }
        $argList = $null
        if ($a -eq '1') { $argList = @('-Managed', '-NonInteractive', '-Yes') }
        elseif ($a -eq '2') { $argList = @('-NonInteractive', '-Yes') }
        elseif ($a -eq '3') { $argList = @('-SelfCheckOnly') }
        elseif ($a -eq '4') { $argList = @('-DryRun', '-NonInteractive', '-Yes') }
        if ($argList) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $self @argList
            exit $LASTEXITCODE
        }
        $badCount++
        Warn ('非法输入（' + $badCount + '/3）')
        if ($badCount -ge 3) { Write-Host '[ERROR] 菜单非法输入超过 3 次，退出码 2' -ForegroundColor Red; exit 2 }
    }
}

function Get-ProcessEnv([string]$Name) {
    try { return [string][Environment]::GetEnvironmentVariable($Name, 'Process') } catch { return '' }
}
function Full-Path([string]$p) {
    if (-not $p) { return '' }
    try { return ([System.IO.Path]::GetFullPath($p)).TrimEnd('\') } catch { return ([string]$p).TrimEnd('\') }
}
function Norm-Path([string]$p) { return (Full-Path $p).Replace('/', '\').ToLowerInvariant() }
function Same-Path([string]$a, [string]$b) {
    if (-not $a -or -not $b) { return $false }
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
function Try-ParseJson([string]$text) {
    if (-not $text) { return $null }
    try { return ($text | ConvertFrom-Json) } catch { }
    $i = $text.IndexOf('{'); $j = $text.LastIndexOf('}')
    if ($i -ge 0 -and $j -gt $i) { try { return ($text.Substring($i, ($j - $i + 1)) | ConvertFrom-Json) } catch { } }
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
function Get-FileSha256([string]$Path) {
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $stream = [System.IO.File]::OpenRead($Path)
            try { return ([BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose() }
        } finally { $sha.Dispose() }
    } catch { return '' }
}
function Copy-TreeMerge([string]$SrcDir, [string]$DstDir) {
    New-Item -ItemType Directory -Force -Path $DstDir | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath $SrcDir -Force) {
        $dest = Join-Path $DstDir $item.Name
        if ($item.PSIsContainer) { Copy-TreeMerge $item.FullName $dest }
        else { Copy-Item -LiteralPath $item.FullName -Destination $dest -Force }
    }
}
function Get-BindConfig {
    $cands = @((Join-Path $TargetDir 'config.json'), (Join-Path $TargetDir 'config.example.json'), $Example)
    foreach ($p in $cands) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            try {
                $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
                $hostVal = if ($j.mcpHost) { [string]$j.mcpHost } else { '127.0.0.1' }
                $portVal = if ($j.mcpPort) { [int]$j.mcpPort } else { 9030 }
                if ($portVal -gt 0 -and $portVal -lt 65536) { return @{ Host = $hostVal; Port = $portVal } }
            } catch { }
        }
    }
    return @{ Host = '127.0.0.1'; Port = 9030 }
}
function Test-TcpListening([string]$BindHost, [int]$Port) {
    $h = $BindHost
    if ($h -eq 'localhost') { $h = '127.0.0.1' }
    if ($h -eq '::1' -or $h -eq '[::1]') { $h = '::1' }
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect($h, $Port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(700)
        if (-not $ok) { return $false }
        try { $client.EndConnect($iar) } catch { return $false }
        return $true
    } catch { return $false } finally { if ($client) { try { $client.Close() } catch { } } }
}
function Get-HealthJson([string]$BindHost, [int]$Port) {
    $h = $BindHost
    if ($h -eq 'localhost') { $h = '127.0.0.1' }
    if ($h -eq '::1') { $h = '[::1]' }
    try {
        $url = 'http://' + $h + ':' + $Port + '/health'
        $req = [System.Net.HttpWebRequest]::Create($url)
        $req.Method = 'GET'; $req.Timeout = 3000; $req.ReadWriteTimeout = 3000; $req.Proxy = $null
        $resp = $req.GetResponse()
        try {
            $stream = $resp.GetResponseStream()
            $reader = New-Object -TypeName System.IO.StreamReader -ArgumentList $stream
            $txt = $reader.ReadToEnd(); $reader.Close()
            return (Try-ParseJson $txt)
        } finally { $resp.Close() }
    } catch { return $null }
}
function Get-ProfileSnapshot([string]$Dir) {
    $out = [ordered]@{}
    if (-not $Dir) { return $out }
    $cfgPath = Join-Path $Dir 'config.json'
    if (Test-Path -LiteralPath $cfgPath -PathType Leaf) {
        try {
            $j = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
            foreach ($name in @('chromeProfileDir', 'chromeUserDataDir', 'userDataDir', 'profileDir', 'chromePath', 'cdpPort', 'chromeLauncher', 'openChromeScript', 'useOpenChrome', 'autoStart')) {
                if ($j.PSObject.Properties.Name -contains $name) { $out['cfg.' + $name] = [string]$j.$name }
            }
        } catch { }
    }
    $pf = Join-Path (Join-Path $Dir 'output') 'profile.json'
    if (Test-Path -LiteralPath $pf -PathType Leaf) { $out['profile.json'] = Get-FileSha256 $pf }
    $ls = Join-Path (Join-Path $Dir 'output') 'launcher-state.json'
    if (Test-Path -LiteralPath $ls -PathType Leaf) {
        try {
            $sj = Get-Content -LiteralPath $ls -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($sj.profile) { $out['launcher.profile'] = [string]$sj.profile }
        } catch { }
    }
    return $out
}
function Compare-Snapshot($Before, $After) {
    foreach ($k in $Before.Keys) {
        if (-not $After.Contains($k)) { return $false }
        if ([string]$Before[$k] -ne [string]$After[$k]) { return $false }
    }
    return $true
}
function Test-DirWritableReadOnly([string]$Path) {
    try {
        $probe = $Path
        while ($probe -and -not (Test-Path -LiteralPath $probe)) {
            $parent = Split-Path -Parent $probe
            if (-not $parent -or $parent -eq $probe) { break }
            $probe = $parent
        }
        if (-not $probe -or -not (Test-Path -LiteralPath $probe)) { return $false }
        $acl = Get-Acl -LiteralPath $probe
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne 'Allow') { continue }
            $idn = [string]$rule.IdentityReference.Value
            $mine = ($idn -ieq $me) -or ($idn -match '\\Users$') -or ($idn -match '\\Everyone$') -or ($idn -match 'Authenticated Users$')
            if (-not $mine) { continue }
            $rights = [string]$rule.FileSystemRights
            if ($rights -match 'Write|Modify|FullControl') { return $true }
        }
        return $false
    } catch { return $true }
}

# 旧注释保留：-GuardCheck -RequestMode install 由预置/adopt 流程取代；未知参数一律参数错误 exit 2。
# -------- 模式与路径 --------
$DataDirFull = Resolve-DataDir
$PluginsRoot = Join-Path $DataDirFull 'mcp-plugins'
$TargetDir = Join-Path $PluginsRoot 'plugin-glm'
$CwdNow = ''
try { $CwdNow = [Environment]::CurrentDirectory } catch { }
$PluginRootEnv = Get-ProcessEnv 'AGENT_MEMORY_PLUGIN_ROOT'
$SelfManaged = (Test-Under $Root $TargetDir) -or (Test-Under $CwdNow $TargetDir) -or
    ($PluginRootEnv -and ((Same-Path $Root $PluginRootEnv) -or (Test-Under $Root $PluginRootEnv) -or (Test-Under $PluginRootEnv $Root)))
$ManagedEnvFlag = ((Get-ProcessEnv 'AGENT_MEMORY_MANAGED_INSTALL') -eq '1') -or ((Get-ProcessEnv 'AGENT_MEMORY_INSTALL_CHILD') -eq '1') -or ((Get-ProcessEnv 'AGENT_MEMORY_MANAGED_RUN') -eq '1') -or ((Get-ProcessEnv 'AGENT_MEMORY_LIFECYCLE') -eq '1')
$IsManagedMode = [bool]$Managed -or $ManagedEnvFlag -or [bool]$SelfManaged
$IsDevTree = (Test-Path -LiteralPath (Join-Path $Root 'progress.md') -PathType Leaf) -and (Test-Path -LiteralPath (Join-Path $Root 'dev') -PathType Container)
$UnderPlugins = $false
try { $UnderPlugins = (Norm-Path $Root).StartsWith((Norm-Path $PluginsRoot) + '\') } catch { $UnderPlugins = $false }
$ManagedExceptions = $IsManagedMode -or $UnderPlugins

# 参数校验（先于菜单/自检的纯参数错误）
if ($Rest.Count -gt 0) { ParamFail ('未知参数：' + ($Rest -join ' ')) }
if ($NonInteractive -and -not ($Managed -or $DryRun -or $Yes -or $SelfCheckOnly)) {
    ParamFail '非交互模式缺少模式参数或 -Yes'
}
if ($PSBoundParameters.Count -eq 0 -and -not ($ManagedEnvFlag -or $UnderPlugins)) {
    $isTty = $true
    try { if ([Console]::IsInputRedirected) { $isTty = $false } } catch { $isTty = $false }
    if ($isTty) { Show-Menu; exit 0 }
    ParamFail '参数错误：无参数仅支持交互式终端；请使用 -Managed / -NonInteractive -Yes / -DryRun / -SelfCheckOnly 或运行 install.bat 交互菜单'
}

if (-not ($DryRun -or $SelfCheckOnly) -and -not $Yes) {
    ParamFail '写入模式需要 -Yes 确认（仅 -DryRun / -SelfCheckOnly 可只读运行）'
}

# -------- ALM 探测（只读；先于自检 ⑤/⑧ 的 ALM 委托路径判定） --------
$script:MemCmd = ''
$script:MemCli = ''
$NodeExeForAlm = 'node'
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
                if ($memCmd) { $out = & $memCmd @items 2>&1; $code = $LASTEXITCODE }
                else { $out = & $nodeExe $memCli @items 2>&1; $code = $LASTEXITCODE }
                return @{ Code = [int]$code; Text = (@($out) -join "`n") }
            } catch { return @{ Code = 1; Text = ('memory invocation failed: ' + $_.Exception.Message) } }
        } -ArgumentList $script:MemCmd, $script:MemCli, $NodeExeForAlm, $argJson
        if (-not (Wait-Job -Job $job -Timeout 120)) {
            Stop-Job -Job $job -ErrorAction SilentlyContinue
            return @{ Code = 124; Text = 'memory command timed out after 120s' }
        }
        $r = @(Receive-Job -Job $job -ErrorAction SilentlyContinue) | Select-Object -Last 1
        if ($r -and $null -ne $r.Code) { return @{ Code = [int]$r.Code; Text = [string]$r.Text } }
        return @{ Code = 1; Text = 'memory command returned no result' }
    } catch { return @{ Code = 1; Text = ('memory invocation failed: ' + $_.Exception.Message) } }
    finally { if ($job) { try { Remove-Job -Job $job -ErrorAction SilentlyContinue } catch { } } }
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

# ================= 8 项只读自检（先于任何写入；fail-closed 零写入） =================
Line '=========================================='
Line (' plugin-glm ' + $PkgVersion + ' setup')
Line '=========================================='
Line ''

$selfCheckEntered = $true
try {
    # ① mcp-plugin.json 可解析、id=plugin-glm、版本与 package.json 一致
    $mfPath = Join-Path $Root 'mcp-plugin.json'
    $mf = $null
    if (Test-Path -LiteralPath $mfPath -PathType Leaf) {
        try { $mf = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $mf = $null }
    }
    if (-not $mf -or [string]$mf.id -ne 'plugin-glm' -or [string]$mf.version -ne $PkgVersion -or -not $PkgVersion -or [int]$mf.schema -ne 1) {
        FailSelfCheck 'manifest-invalid' 7 ('mcp-plugin.json 无效或版本不一致（package=' + $PkgVersion + '）')
    }
    # ② 必需文件齐全
    $requiredFiles = @(
        'install.ps1', 'install.bat', 'mcp-plugin.json', 'package.json', 'config.example.json', 'README.md',
        'scripts\glm-mcp-server.mjs', 'scripts\start.bat', 'scripts\start.ps1', 'scripts\stop.bat', 'scripts\stop.ps1',
        'scripts\lib\server-tools.mjs', 'scripts\lib\task-store.mjs', 'scripts\lib\task-scheduler.mjs', 'scripts\lib\task-diagnostics.mjs',
        'scripts\lib\glm-page.mjs', 'scripts\lib\request-dedup.mjs',
        'programfiles\skills\plugin-glm\SKILL.md'
    )
    foreach ($rf in $requiredFiles) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root $rf) -PathType Leaf)) {
            FailSelfCheck 'required-file-missing' 7 ('缺少必需文件：' + $rf)
        }
    }
    # ③ 原始包/文件清单无禁止项（受管/在 target 下运行时的 ALM 例外）
    $manifestPath = Join-Path $Root 'MANIFEST.sha256'
    $hasManifest = Test-Path -LiteralPath $manifestPath -PathType Leaf
    $forbiddenEntryRe = '(^|/)(config\.json|history|trash|dev)(/|$)|^output(/|$)|\.lock$'
    if ($hasManifest) {
        $lines = @(Get-Content -LiteralPath $manifestPath -Encoding UTF8 | Where-Object { $_.Trim() -and -not $_.Trim().StartsWith('#') })
        foreach ($ln in $lines) {
            $m = [regex]::Match($ln, '^([0-9a-fA-F]{64})\s+\*?(.+)$')
            if (-not $m.Success) { FailSelfCheck 'hash-mismatch' 7 ('MANIFEST.sha256 行格式非法：' + $ln.Substring(0, [Math]::Min(80, $ln.Length))) }
            $rel = $m.Groups[2].Value.Trim().Replace('\', '/')
            if ($rel -match $forbiddenEntryRe) { FailSelfCheck 'forbidden-file-in-package' 7 ('清单包含禁止项：' + $rel) }
        }
    }
    if (-not $IsDevTree) {
        $badItems = @()
        $rootTop = @(Get-ChildItem -LiteralPath $Root -Force -ErrorAction SilentlyContinue)
        foreach ($item in $rootTop) {
            $name = $item.Name
            if ($ManagedExceptions) {
                if ($name -ieq 'output' -and $item.PSIsContainer) { continue }
                if ($name -ieq 'mcp-plugin.json' -or $name -ieq 'config.json' -or $name -ieq '.preseed.json' -or $name -ieq 'MANIFEST.sha256') { continue }
                if (-not $item.PSIsContainer -and $name -match '\.lock$') { continue }
            } else {
                if ($item.PSIsContainer) {
                    if (@('output', 'history', 'trash', 'dev') -contains $name.ToLowerInvariant()) { $badItems += ($name + '\'); continue }
                } else {
                    if ($name -ieq 'config.json') { $badItems += $name; continue }
                    if ($name -match '\.lock$') { $badItems += $name; continue }
                }
            }
        }
        if ($badItems.Count -gt 0) { FailSelfCheck 'forbidden-file-in-package' 7 ('包内存在禁止项：' + ($badItems -join ',')) }
    }
    # ④ MANIFEST.sha256 可解析并逐文件比对（受管例外：仅比对非 runtimePaths/非 ALM 所有文件）
    if ($hasManifest) {
        $lines = @(Get-Content -LiteralPath $manifestPath -Encoding UTF8 | Where-Object { $_.Trim() -and -not $_.Trim().StartsWith('#') })
        if ($lines.Count -lt 1) { FailSelfCheck 'hash-mismatch' 7 'MANIFEST.sha256 为空' }
        foreach ($ln in $lines) {
            $m = [regex]::Match($ln, '^([0-9a-fA-F]{64})\s+\*?(.+)$')
            if (-not $m.Success) { FailSelfCheck 'hash-mismatch' 7 ('MANIFEST.sha256 行格式非法：' + $ln.Substring(0, [Math]::Min(80, $ln.Length))) }
            $want = $m.Groups[1].Value.ToLowerInvariant()
            $rel = $m.Groups[2].Value.Trim().Replace('\', '/')
            if ($rel -match '(^|/)\.\.(/|$)' -or $rel.StartsWith('/')) { FailSelfCheck 'hash-mismatch' 7 ('MANIFEST 路径越界：' + $rel) }
            $relWin = $rel.Replace('/', '\')
            if ($ManagedExceptions) {
                $low = $rel.ToLowerInvariant()
                if ($low -eq 'config.json' -or $low -eq 'output' -or $low.StartsWith('output/') -or $low -eq '.preseed.json' -or $low.EndsWith('.lock')) { continue }
                if ($low -eq 'mcp-plugin.json') { continue }
            }
            $fp = Join-Path $Root $relWin
            if (-not (Test-Path -LiteralPath $fp -PathType Leaf)) { FailSelfCheck 'hash-mismatch' 7 ('清单文件缺失：' + $rel) }
            $got = Get-FileSha256 $fp
            if ($got -ne $want) { FailSelfCheck 'hash-mismatch' 7 ('文件哈希不匹配：' + $rel) }
        }
    } elseif (-not $IsDevTree) {
        FailSelfCheck 'hash-mismatch' 7 '包内缺少可解析的 MANIFEST.sha256（开发树除外）'
    }

    # ⑤ Node≥18：仅预置/独立实际写入路径生效；可用 ALM 且能力闸门通过时只告警并委托；-Managed 交给 start.bat/ALM。
    $AlmCapable = Test-AlmCapable
    $NodeExe = ''
    if (-not $IsManagedMode) {
        $NodeExe = Resolve-NodeExe
        if (-not $NodeExe) {
            if ($AlmCapable) { Warn 'Node.js 18+ 未找到；检测到可用 ALM，将委托 ALM（由 ALM 注入节点）' }
            else { FailSelfCheck 'node-too-old' 7 'Node.js 18+ not found (AGENT_MEMORY_NODE / runtime\win32-x64\node.exe / PATH)' }
        }
    } else {
        Step 'managed mode: Node>=18 check delegated to lifecycle start.bat / ALM'
    }

    # ⑥ 目标可写且不在源码目录内（受管 $Root==target 合法）
    $rootIsTarget = $IsManagedMode -and (Same-Path $Root $TargetDir)
    if (-not $rootIsTarget) {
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
    }
    if (-not (Test-DirWritableReadOnly $TargetDir)) {
        Write-Host ('[ERROR] target-not-writable: ' + $TargetDir) -ForegroundColor Red
        exit 6
    }

    # ⑦ 独立安装未提权（DryRun/SelfCheckOnly 只告警）
    if (-not $IsManagedMode -and (Is-Elevated)) {
        if ($DryRun -or $SelfCheckOnly) { Warn 'elevated session: self-check/dry-run only; real standalone install is refused (run as normal user)' }
        else { Fail 'refusing standalone install from an elevated session; run install.ps1 as the normal user (or install through agent-local-memory).' 5 }
    }

    # ⑧ 端口占用（主机/端口取 target config.json，缺失取 config.example.json；不写死 9030）
    $Bind = Get-BindConfig
    $Port = [int]$Bind.Port
    $BindHost = [string]$Bind.Host
    $Listening = Test-TcpListening $BindHost $Port
    if ($DryRun -or $SelfCheckOnly) {
        if ($Listening) { Warn ('port ' + $Port + ' is responding (legacy/other instance); dry-run/self-check only warns') }
    } elseif ($IsManagedMode) {
        if ($Listening) {
            $hj = Get-HealthJson $BindHost $Port
            $sameTarget = $false
            if ($hj -and $hj.root -and (Same-Path ([string]$hj.root) $TargetDir)) { $sameTarget = $true }
            if (-not $sameTarget) {
                $ecode = if ($hj -and [string]$hj.plugin -eq 'plugin-glm') { 'legacy-plugin-running' } else { 'port-occupied' }
                FailSelfCheck $ecode 43 ('配置端口 ' + $Port + ' 已被占用；零写入')
            }
        }
    } else {
        if ($Listening) {
            $hj = Get-HealthJson $BindHost $Port
            $sameInstance = $false
            if ($hj -and $hj.root -and ((Same-Path ([string]$hj.root) $Root) -or (Same-Path ([string]$hj.root) $TargetDir))) { $sameInstance = $true }
            if ($sameInstance) {
                FailSelfCheck 'instance-running' 43 ('独立就地升级检测到旧实例仍在运行（root=' + [string]$hj.root + '）；请先停止再安装；零写入')
            } else {
                Warn ('port ' + $Port + ' is responding (other service); standalone/preseed install continues with warning')
            }
        }
    }
} catch {
    if ($_.Exception.Message -match 'exit-6-or-7-already-handled') { throw }
    FailSelfCheck 'self-check-exception' 7 ([string]$_.Exception.Message)
}
Step 'self-check passed (8 items, read-only)'

if ($SelfCheckOnly) {
    $okObj = [ordered]@{ ok = $true; stage = 'self-check'; exitCode = 0; detail = 'all checks passed (read-only)' }
    Write-Host ($okObj | ConvertTo-Json -Compress -Depth 4)
    exit 0
}

$explicitWriteMcp = $PSBoundParameters.ContainsKey('WriteMcp')
if ($IsManagedMode -and $explicitWriteMcp) { Warn '-WriteMcp 在受管模式被忽略（受管零宿主写入）' }

# -------- 受管模式：只初始化 target config.json（保留既有，不碰 output/profile.json） --------
if ($IsManagedMode) {
    if (-not (Test-Path -LiteralPath $Example -PathType Leaf)) { Fail ('config.example.json missing: ' + $Example) 1 }
    if ($DryRun) {
        if (Test-Path -LiteralPath $CfgFile -PathType Leaf) { Step 'config.json exists (would keep)' } else { Step 'would create config.json from config.example.json' }
        if ($Listening) { Warn ('port ' + $Port + ' is responding (legacy/other instance); real managed install checks before write') }
        Step 'managed mode: no host config / skill / Chrome / ALM writes'
        Step 'managed mode: existing config.json and output/profile.json are preserved byte-for-byte (Chrome profile reuse)'
        Line '(dry run: no files changed)'
        exit 0
    }
    $profileBefore = Get-ProfileSnapshot $Root
    $cfgExisted = Test-Path -LiteralPath $CfgFile -PathType Leaf
    $cfgBytesBefore = ''
    if ($cfgExisted) { try { $cfgBytesBefore = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($CfgFile)) } catch { } }
    try {
        if ($cfgExisted) {
            Step 'config.json exists (kept; Chrome profile parameters reused unchanged)'
        } else {
            if (-not (Same-Path $Root $TargetDir)) { New-Item -ItemType Directory -Force -Path $Root | Out-Null }
            Copy-Item -LiteralPath $Example -Destination $CfgFile -Force
            Step 'created config.json from config.example.json (existing output/profile.json still preferred)'
        }
    } catch {
        Fail ('managed write failed: ' + $_.Exception.Message) 1
    }
    # 安装后验证（受管模式仅文件/版本；不启动服务）
    $verifyErrors = @()
    foreach ($rf in $requiredFiles) { if (-not (Test-Path -LiteralPath (Join-Path $Root $rf) -PathType Leaf)) { $verifyErrors += ('missing:' + $rf) } }
    try {
        $mf2 = Get-Content -LiteralPath (Join-Path $Root 'mcp-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $pkg2 = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([string]$mf2.version -ne [string]$pkg2.version -or [string]$mf2.id -ne 'plugin-glm') { $verifyErrors += 'version-or-id-mismatch' }
    } catch { $verifyErrors += 'version-read-failed' }
    if ($cfgExisted) {
        $cfgBytesAfter = ''
        try { $cfgBytesAfter = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($CfgFile)) } catch { }
        if ($cfgBytesBefore -ne $cfgBytesAfter) { $verifyErrors += 'config.json-modified' }
    }
    $profileAfter = Get-ProfileSnapshot $Root
    if (-not (Compare-Snapshot $profileBefore $profileAfter)) { $verifyErrors += 'chrome-profile-config-modified' }
    if ($verifyErrors.Count -gt 0) {
        Write-Host '[ERROR] 受管模式安装后验证失败（文件/版本）；由 ALM 按 v0.4 非零失败整单回滚' -ForegroundColor Red
        Write-Host ('[ERROR] ' + ($verifyErrors -join ','))
        exit 8
    }
    Line 'Done (managed).'
    exit 0
}

# -------- 独立/预置模式 --------
$argList = @('mcp', 'install', '--data-dir', $DataDirFull, '--dir', $Root, '--agents', 'opencode', '--yes', '--force', '--json')
if ($AlmCapable) {
    Step 'agent-local-memory 1.5.13+ detected with required capabilities; delegating managed install'
    if ($DryRun) { $argList += '--dry-run' }
    $res = Invoke-Memory $argList
    if ($res.Text) { Line $res.Text }
    if ($res.Code -ne 0) { exit $res.Code }
    exit 0
}

if ($DryRun) {
    Step ('would preset target: ' + $TargetDir)
    foreach ($f in @('package.json', 'config.example.json', 'install.ps1', 'install.bat', 'README.md', 'mcp-plugin.json')) {
        if (Test-Path -LiteralPath (Join-Path $Root $f) -PathType Leaf) { Step ('would copy ' + $f) }
    }
    foreach ($d in @('scripts', 'programfiles')) {
        if (Test-Path -LiteralPath (Join-Path $Root $d)) { Step ('would copy ' + $d + '\') }
    }
    Step 'would ensure target\config.json (from config.example.json, keep existing)'
    Step ('would write ' + (Join-Path $TargetDir '.preseed.json'))
    Step ('Node: ' + $NodeExe)
    Step ('Data dir: ' + $DataDirFull)
    Step ('Target:   ' + $TargetDir)
    Step ('Mode:     standalone/preseed')
    Step 'empty-shell preseed creates only target install files + config + marker; existing config.json/output/profile.json preserved; does not write ALM skeleton/registry/backups/locks'
    Line '(dry run: no files changed)'
    exit 0
}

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

# 写入前快照：Chrome profile 参数必须原样复用（不得因升级清空）
$profileBefore = Get-ProfileSnapshot $TargetDir
$targetCfgPath = Join-Path $TargetDir 'config.json'
$targetCfgExisted = Test-Path -LiteralPath $targetCfgPath -PathType Leaf
$targetCfgBytesBefore = ''
if ($targetCfgExisted) { try { $targetCfgBytesBefore = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($targetCfgPath)) } catch { } }
$targetExistedBefore = Test-Path -LiteralPath $TargetDir
$writtenFiles = @()
$writtenDirs = @()
$targetExample = Join-Path $TargetDir 'config.example.json'
$rollbackDir = ''
$rollbackOverwritten = @()
$rollbackCreatedFiles = @()
$rollbackCreatedDirs = @()
$targetCfgCreatedNow = $false
$markerExistedBefore = Test-Path -LiteralPath $preseedMarker -PathType Leaf

# 0.10.0：独立模式升级失败精确回滚——复制前备份将被覆盖的旧文件，记录本次新建的文件/目录；
# 失败时仅恢复旧文件、删除本次新建项，绝不整目录删除既有 scripts/、programfiles/。
function Register-RollbackTarget([string]$absPath, [string]$relKey) {
    $relClean = $relKey
    while ($relClean.StartsWith('\') -or $relClean.StartsWith('/')) { $relClean = $relClean.Substring(1) }
    if ([System.IO.File]::Exists($absPath)) {
        try {
            if (-not $script:rollbackDir) {
                $script:rollbackDir = Join-Path ([System.IO.Path]::GetTempPath()) ('plugin-glm-rollback-' + $PID + '-' + ([Guid]::NewGuid()).ToString('N').Substring(0, 8))
            }
            $bk = Join-Path $script:rollbackDir $relClean
            $bkDir = Split-Path -Parent $bk
            if ($bkDir -and -not [System.IO.Directory]::Exists($bkDir)) { [void][System.IO.Directory]::CreateDirectory($bkDir) }
            [System.IO.File]::Copy($absPath, $bk, $true)
            $script:rollbackOverwritten += $relClean
        } catch {
            # 备份失败（旧文件被占用）：不登记覆盖；后续写入失败时旧文件保持原样
        }
    } else {
        $script:rollbackCreatedFiles += $relClean
    }
}
if (-not (Same-Path $Root $TargetDir)) {
    foreach ($f in $allowedFiles) {
        $srcF = Join-Path $Root $f
        if (Test-Path -LiteralPath $srcF -PathType Leaf) { Register-RollbackTarget (Join-Path $TargetDir $f) $f }
    }
    foreach ($d in $allowedDirs) {
        $srcDir = Join-Path $Root $d
        if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) { continue }
        if (-not [System.IO.Directory]::Exists((Join-Path $TargetDir $d))) { $rollbackCreatedDirs += $d }
        foreach ($sd in @(Get-ChildItem -LiteralPath $srcDir -Recurse -Directory -Force -ErrorAction SilentlyContinue)) {
            $relD = $sd.FullName.Substring($Root.Length).TrimStart([char]92)
            if (-not [System.IO.Directory]::Exists((Join-Path $TargetDir $relD))) { $rollbackCreatedDirs += $relD }
        }
        foreach ($sf in @(Get-ChildItem -LiteralPath $srcDir -Recurse -File -Force -ErrorAction SilentlyContinue)) {
            $relF = $sf.FullName.Substring($Root.Length).TrimStart([char]92)
            Register-RollbackTarget (Join-Path $TargetDir $relF) $relF
        }
    }
    if ($markerExistedBefore) { Register-RollbackTarget $preseedMarker '.preseed.json' }
}

try {
    if (-not $targetExistedBefore) { New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null }
    if (-not (Same-Path $Root $TargetDir)) {
        foreach ($f in $allowedFiles) {
            $src = Join-Path $Root $f
            if (Test-Path -LiteralPath $src -PathType Leaf) {
                Copy-Item -LiteralPath $src -Destination (Join-Path $TargetDir $f) -Force
                $writtenFiles += $f
            }
        }
        foreach ($d in $allowedDirs) {
            $srcDir = Join-Path $Root $d
            if (-not (Test-Path -LiteralPath $srcDir)) { continue }
            Copy-TreeMerge $srcDir (Join-Path $TargetDir $d)
            $writtenDirs += $d
        }
        Step ('preseed files copied to ' + $TargetDir)
    } else {
        Step 'source is the preseed target; files already in place'
    }
    if (-not (Test-Path -LiteralPath $targetCfgPath -PathType Leaf)) {
        if (Test-Path -LiteralPath $targetExample -PathType Leaf) {
            Copy-Item -LiteralPath $targetExample -Destination $targetCfgPath -Force
            $targetCfgCreatedNow = $true
            Step 'created target config.json from config.example.json'
        } else {
            throw ('config.example.json missing in ' + $TargetDir)
        }
    } else {
        Step 'target config.json exists (kept byte-for-byte; Chrome profile reused)'
    }
    $marker = [ordered]@{
        schema = 1
        reservedFor = 'agent-local-memory'
        pluginId = 'plugin-glm'
        version = $PkgVersion
        createdAt = (Get-Date).ToString('o')
        source = 'plugin-glm-installer'
        chromeProfileConfigPreserved = $true
    }
    $marker | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $preseedMarker -Encoding UTF8
    Step ('preseed marker written: ' + $preseedMarker)

    # 独立模式仅在显式 -WriteMcp 时写宿主 MCP 配置/skill（默认零宿主写入）。
    if ($WriteMcp) {
        if ($NodeExe) {
            try {
                $skillOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-skill.mjs') 2>&1
                Step ('skill: ' + (@($skillOut) -join ';'))
                $mcpOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-mcp-config.mjs') 2>&1
                Step ('MCP config: ' + (@($mcpOut) -join ';'))
            } catch { Warn ('host config write failed: ' + $_.Exception.Message) }
        } else { Warn 'Node unavailable; skipped -WriteMcp host config' }
    } else {
        Step 'host MCP config / skill not written (use -WriteMcp explicitly if desired)'
    }
} catch {
    $errMsg = [string]$_.Exception.Message
    # 写入阶段失败：精确回滚本次写入（仅删除本次新建文件/目录并恢复被覆盖的旧文件备份；不整目录删除既有安装）。
    try {
        if (-not $targetExistedBefore) {
            if ([System.IO.Directory]::Exists($TargetDir)) { [System.IO.Directory]::Delete($TargetDir, $true) }
        } elseif (-not (Same-Path $Root $TargetDir)) {
            foreach ($rel in $rollbackCreatedFiles) {
                try {
                    $fp2 = Join-Path $TargetDir $rel
                    if ([System.IO.File]::Exists($fp2)) { [System.IO.File]::Delete($fp2) }
                } catch { }
            }
            foreach ($rel in $rollbackOverwritten) {
                try {
                    $bk = Join-Path $rollbackDir $rel
                    $dest = Join-Path $TargetDir $rel
                    if ([System.IO.File]::Exists($bk)) {
                        $dstDir = Split-Path -Parent $dest
                        if ($dstDir -and -not [System.IO.Directory]::Exists($dstDir)) { [void][System.IO.Directory]::CreateDirectory($dstDir) }
                        [System.IO.File]::Copy($bk, $dest, $true)
                    }
                } catch { }
            }
            if ($targetCfgCreatedNow -and [System.IO.File]::Exists($targetCfgPath)) { try { [System.IO.File]::Delete($targetCfgPath) } catch { } }
            foreach ($relD in @($rollbackCreatedDirs | Sort-Object { $_.Length } -Descending)) {
                try {
                    $dp = Join-Path $TargetDir $relD
                    if ([System.IO.Directory]::Exists($dp) -and @(Get-ChildItem -LiteralPath $dp -Force -ErrorAction SilentlyContinue).Count -eq 0) { [System.IO.Directory]::Delete($dp, $false) }
                } catch { }
            }
        }
    } catch { }
    if ($rollbackDir -and [System.IO.Directory]::Exists($rollbackDir)) { try { [System.IO.Directory]::Delete($rollbackDir, $true) } catch { } }
    Fail ('install write failed (rolled back): ' + $errMsg) 1
}
if ($rollbackDir -and [System.IO.Directory]::Exists($rollbackDir)) { try { [System.IO.Directory]::Delete($rollbackDir, $true) } catch { } }

# 安装后验证（独立模式：文件/版本 + 静态启动检查；失败不回滚已写文件、输出清单与下一步；重复安装幂等）
$verifyErrors = @()
foreach ($rf in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $TargetDir $rf) -PathType Leaf)) { $verifyErrors += ('missing:' + $rf) }
}
try {
    $mfT = Get-Content -LiteralPath (Join-Path $TargetDir 'mcp-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $pkgT = Get-Content -LiteralPath (Join-Path $TargetDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ([string]$mfT.version -ne [string]$pkgT.version -or [string]$pkgT.version -ne $PkgVersion -or [string]$mfT.id -ne 'plugin-glm') { $verifyErrors += 'version-or-id-mismatch' }
} catch { $verifyErrors += 'version-read-failed' }
if (-not $NodeExe) { $verifyErrors += 'node-missing' }
else {
    & $NodeExe --check (Join-Path $TargetDir 'scripts\glm-mcp-server.mjs') *> $null
    if ($LASTEXITCODE -ne 0) { $verifyErrors += 'service-syntax-check-failed' }
}
if ($targetCfgExisted) {
    $targetCfgBytesAfter = ''
    try { $targetCfgBytesAfter = [Convert]::ToBase64String([System.IO.File]::ReadAllBytes($targetCfgPath)) } catch { }
    if ($targetCfgBytesBefore -ne $targetCfgBytesAfter) { $verifyErrors += 'config.json-modified' }
}
$profileAfter = Get-ProfileSnapshot $TargetDir
if (-not (Compare-Snapshot $profileBefore $profileAfter)) { $verifyErrors += 'chrome-profile-config-modified' }
if ($verifyErrors.Count -gt 0) {
    Write-Host '[ERROR] 安装后验证失败（独立模式不回滚已写入文件）' -ForegroundColor Red
    Write-Host ('[ERROR] 失败项: ' + ($verifyErrors -join ','))
    Write-Host ('[INFO] 已写入条目: ' + ((@($writtenFiles) + @($writtenDirs) + @('.preseed.json')) -join ', '))
    Write-Host ('[INFO] 下一步: 检查 Node 可用性与 ' + $TargetDir + ' 文件完整性；修复后重试安装（重复安装幂等），或手工移除该目录')
    exit 8
}
Line ''
Line 'Done. Next:' -ForegroundColor Cyan
Line ('  1. Run from preseed target: ' + (Join-Path $TargetDir 'scripts\start.bat') + ' -visible (first sign-in) or -mcp-bg (background).')
Line ('  2. After agent-local-memory 1.5.13+ is available, adopt this reserved target via: memory mcp adopt --dir "' + $TargetDir + '" --agents opencode --yes')
Line '  3. Existing Chrome profile config (config.json chromeProfileDir/profile.json) is preserved and reused.'
exit 0
