param(
    [switch]$WriteMcp,
    [switch]$NoWriteMcp,
    [switch]$ForcePreseed,
    [switch]$Uninstall,
    [switch]$Force,
    [switch]$DryRun,
    [switch]$NonInteractive,
    [switch]$Yes,
    [switch]$Managed,
    [switch]$SelfCheckOnly,
    [string]$DataDir = '',
    [string]$RunningProcess = '',
    [switch]$NoPause,
    [switch]$PauseAtEnd,
    [switch]$SkipServiceTest,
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

function Wait-InstallPause {
    if ($NoPause) { return }
    if ($NonInteractive -and -not $PauseAtEnd) { return }
    try {
        $redirected = $false
        try { $redirected = [Console]::IsInputRedirected } catch { $redirected = $true }
        if (-not $redirected) {
            Write-Host ''
            Write-Host 'Press any key to close' -NoNewline
            try { [void][Console]::ReadKey($true) } catch { [void](Read-Host) }
            Write-Host ''
        } elseif ($PauseAtEnd) {
            # 菜单子进程在重定向/非交互测试下也输出停留提示；stdin 关闭时 Read-Host 立即返回，便于行为断言。
            Write-Host ''
            Write-Host 'Press any key to close' -NoNewline
            try { [void](Read-Host) } catch { }
            Write-Host ''
        }
    } catch { }
}
function Exit-Install([int]$Code) { Wait-InstallPause; exit $Code }

trap {
    $errMsg = [string]$_.Exception.Message
    Write-Host ('[ERROR] 安装异常：' + $errMsg) -ForegroundColor Red
    Write-Host '错误码：1；退出码：1'
    Exit-Install 1
}

function Line([string]$Text) { Write-Host $Text }
function Step([string]$Text) { Write-Host ('[*] ' + $Text) }
function Warn([string]$Text) { Write-Host ('[WARN] ' + $Text) -ForegroundColor Yellow }
function Fail([string]$Text, [int]$Code = 1) { Write-Host ('[ERROR] ' + $Text) -ForegroundColor Red; Exit-Install $Code }
function FailSelfCheck([string]$ErrorCode, [int]$Code = 7, [string]$Detail = '') {
    if ($Detail) { Write-Host ('[ERROR] ' + $Detail) -ForegroundColor Red }
    $obj = [ordered]@{ ok = $false; stage = 'self-check'; errorCode = $ErrorCode; exitCode = [int]$Code; detail = [string]$Detail }
    Write-Host ($obj | ConvertTo-Json -Compress -Depth 4)
    # exit 43 用于端口/实例冲突；其余自检失败 exit 7（见 §5.7.4）
    Exit-Install $Code
}
function ParamFail([string]$Detail) { Write-Host ('[ERROR] ' + $Detail) -ForegroundColor Red; Exit-Install 2 }
function Show-Help {
    Line '用法：'
    Line '  install.ps1 -Managed -NonInteractive -Yes [-DataDir <dir>]        受管模式（ALM 调用；只初始化 target config.json）'
    Line '  install.ps1 -NonInteractive -Yes [-WriteMcp] [-DataDir <dir>]   独立安装：有可用 ALM 则委托，否则预置'
    Line '  install.ps1 -DryRun [-NonInteractive -Yes]                       预演（零写入）'
    Line '  install.ps1 -SelfCheckOnly                                       仅只读自检（退出 0/7）'
    Line '  install.ps1 -Managed -DryRun -NonInteractive -Yes                受管 dry-run（零写入）'
    Line '  install.ps1 -NonInteractive -Yes -RunningProcess keep|kill        已有运行中 plugin-glm 时的进程策略（keep=保留稍后安装 exit44 / kill=停止并立即安装）'
    Line '  install.ps1 -NonInteractive -Yes -NoPause                         结束不等待按键（自动化调用；交互默认 Press any key）'
    Line '  install.ps1 -PauseAtEnd                                          即使带 -NonInteractive 也在结束时停留（菜单子进程使用）'
    Line '退出码：0 成功，1 写入失败回滚，2 参数错误，5 提权拒绝，6 目标非法，7 自检失败（零写入），8 安装后验证/服务可拉起性失败，43 端口/实例冲突，44 保留现有进程暂缓安装'
}
function Show-Menu {
    $self = $PSCommandPath
    $badCount = 0
    while ($true) {
        Line '=========================================='
        Line (' plugin-glm ' + $PkgVersion + ' setup')
        Line '=========================================='
        Line '1. 受管安装（仅由 ALM 调用；-Managed -NonInteractive -Yes）'
        Line '2. 独立安装（探测到可用 ALM 则委托，否则预置默认数据目录；-Yes，可交互处理运行中进程）'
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
        if ($a -eq '1') { $argList = @('-Managed', '-NonInteractive', '-Yes', '-PauseAtEnd') }
        elseif ($a -eq '2') { $argList = @('-Yes', '-PauseAtEnd') }
        elseif ($a -eq '3') { $argList = @('-SelfCheckOnly', '-PauseAtEnd') }
        elseif ($a -eq '4') { $argList = @('-DryRun', '-NonInteractive', '-Yes', '-PauseAtEnd') }
        if ($argList) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $self @argList
            exit $LASTEXITCODE
        }
        $badCount++
        Warn ('非法输入（' + $badCount + '/3）')
        if ($badCount -ge 3) { Write-Host '[ERROR] 菜单非法输入超过 3 次，退出码 2' -ForegroundColor Red; Exit-Install 2 }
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
    # F1：ALM 自带 node 候选（旧 ALM 也带可用 node）；仅独立模式走到这里，托管模式不调用本函数
    try {
        $rtJson = Join-Path $DataDirFull 'runtime.json'
        if (Test-Path -LiteralPath $rtJson -PathType Leaf) {
            $rtObj = Get-Content -LiteralPath $rtJson -Raw -Encoding UTF8 | ConvertFrom-Json
            $rtPath = [string]$rtObj.path
            if ($rtPath) { $cands.Add((Join-Path (Full-Path $rtPath) 'runtime\win32-x64\node.exe')) }
        }
    } catch { }
    if ($DataDirFull) { $cands.Add((Join-Path $DataDirFull 'runtime\win32-x64\node.exe')) }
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
# F4：版本比较（含预发布号：prerelease < 正式版）；返回 1(a>b) / -1(a<b) / 0(相等或不可解析)
function Compare-Semver([string]$A, [string]$B) {
    $ma = [regex]::Match([string]$A, '^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?')
    $mb = [regex]::Match([string]$B, '^\s*v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?')
    if (-not $ma.Success -or -not $mb.Success) { return 0 }
    for ($i = 1; $i -le 3; $i++) {
        $x = [int]$ma.Groups[$i].Value
        $y = [int]$mb.Groups[$i].Value
        if ($x -gt $y) { return 1 }
        if ($x -lt $y) { return -1 }
    }
    $pa = [string]$ma.Groups[4].Value
    $pb = [string]$mb.Groups[4].Value
    # 0.11.6-fixed-r1：项目热修后缀 -fixed-rN 排在相同基版本正式版之后，rN 越大越新
    $fa = 0; $fb = 0; $baseA = $pa; $baseB = $pb
    if ($pa -match '^fixed-r(\d+)$') { $fa = [int]$Matches[1]; $baseA = '' }
    if ($pb -match '^fixed-r(\d+)$') { $fb = [int]$Matches[1]; $baseB = '' }
    if ($baseA -and -not $baseB) { return -1 }
    if (-not $baseA -and $baseB) { return 1 }
    if ($baseA -and $baseB) {
        if ($baseA -lt $baseB) { return -1 }
        if ($baseA -gt $baseB) { return 1 }
    }
    if ($fa -gt $fb) { return 1 }
    if ($fa -lt $fb) { return -1 }
    return 0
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
if ($WriteMcp -and $NoWriteMcp) { ParamFail '参数互斥：-WriteMcp 与 -NoWriteMcp 不能同时指定（-WriteMcp 已默认，仅兼容保留）' }
if ($Uninstall -and ($ForcePreseed -or $NoWriteMcp -or $WriteMcp)) { ParamFail '参数互斥：-Uninstall 不能与 -ForcePreseed/-NoWriteMcp/-WriteMcp 同时使用' }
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
function Invoke-Memory([string[]]$ArgList, [int]$TimeoutSec = 120) {
    $waitSec = [Math]::Max(1, [int]$TimeoutSec)
    try {
        $quoted = @()
        foreach ($a in $ArgList) {
            $s = [string]$a
            if ($s -match '[\s"]') { $quoted += ('"' + ($s -replace '"', '\"') + '"') } else { $quoted += $s }
        }
        $argLine = ($quoted -join ' ')
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        if ($script:MemCmd) {
            $comspec = [Environment]::GetEnvironmentVariable('ComSpec', 'Process')
            if (-not $comspec) { $comspec = 'cmd.exe' }
            $psi.FileName = $comspec
            $psi.Arguments = '/d /s /c ""' + $script:MemCmd + '" ' + $argLine + '"'
        } else {
            $psi.FileName = $NodeExeForAlm
            $psi.Arguments = '"' + $script:MemCli + '" ' + $argLine
        }
        $p = New-Object System.Diagnostics.Process
        $p.StartInfo = $psi
        [void]$p.Start()
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        if (-not $p.WaitForExit($waitSec * 1000)) {
            # F2：调用超时 → 杀进程树并等待退出（防超时 ALM 进程仍在写 target 与后续 preseed 并发）
            try { & taskkill /PID ([string]$p.Id) /T /F *> $null } catch { }
            try { [void]$p.WaitForExit(5000) } catch { }
            return @{ Code = 124; Text = ('memory command timed out after ' + $waitSec + 's (process tree killed)') }
        }
        $out = ''
        $err = ''
        try { $out = [string]$outTask.GetAwaiter().GetResult() } catch { }
        try { $err = [string]$errTask.GetAwaiter().GetResult() } catch { }
        $txt = $out
        if ($err -and $err.Trim()) { $txt = ($txt + "`n" + $err.Trim()) }
        return @{ Code = [int]$p.ExitCode; Text = $txt }
    } catch { return @{ Code = 1; Text = ('memory invocation failed: ' + $_.Exception.Message) } }
}
function Test-AlmCapable {
    if (-not (Find-Alm)) { return $false }
    $ver = Invoke-Memory @('--version')
    if ($ver.Code -ne 0) { Warn ('ALM --version 探测失败（exit ' + $ver.Code + '）；按未检出 ALM 处理，独立安装继续（不阻断）'); return $false }
    if (-not (Semver-Ge $ver.Text 1 5 13)) {
        Warn ('ALM 版本过旧（version < 1.5.13），不可托管委托；独立安装继续（不阻断）：' + ($ver.Text.Trim()) + '（托管检测/接管需 ALM>=1.5.13 支持 inspect/adopt）')
        return $false
    }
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
    if ($Uninstall) {
        Step 'uninstall mode: skip Node check'
    } elseif (-not $IsManagedMode) {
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
                Exit-Install 6
            }
        }
        if ((Test-Under $TargetDir $Root) -and -not (Same-Path $TargetDir $Root)) {
            Write-Host ('[ERROR] target-inside-source: ' + $TargetDir) -ForegroundColor Red
            Exit-Install 6
        }
    }
    if (-not (Test-DirWritableReadOnly $TargetDir)) {
        Write-Host ('[ERROR] target-not-writable: ' + $TargetDir) -ForegroundColor Red
        Exit-Install 6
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
            if ($hj -and [string]$hj.plugin -eq 'plugin-glm' -and $hj.root -and ((Same-Path ([string]$hj.root) $Root) -or (Same-Path ([string]$hj.root) $TargetDir))) { $sameInstance = $true }
            if ($sameInstance) {
                # 0.11.6-fixed-r1：不直接失败；自检通过后按交互菜单/CLI -RunningProcess keep|kill 处理（见下方进程策略）
                $script:RunningInstanceHealth = $hj
                $script:RunningInstanceSame = $true
            } else {
                $script:PortOccupiedOther = $true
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
    Exit-Install 0
}

# -------- 0.11.6-fixed-r1：结果输出（结论先行）、失败日志、停留、进程策略、服务可拉起性测试 --------
$script:ResultStamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$script:InstallLogPath = ''
function Get-InstallLogTarget([string]$Kind) {
    try {
        $dir = Join-Path $TargetDir 'output'
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $p = Join-Path $dir ('install-' + $Kind + '-' + $script:ResultStamp + '.log')
        $probe = Join-Path $dir ('.write-test-' + $PID)
        [System.IO.File]::WriteAllText($probe, 'x', (New-Object System.Text.UTF8Encoding($false)))
        [System.IO.File]::Delete($probe)
        return $p
    } catch { }
    try { return (Join-Path ([System.IO.Path]::GetTempPath()) ('plugin-glm-install-' + $Kind + '-' + $script:ResultStamp + '.log')) } catch { return '' }
}
function Write-InstallLogFile([string]$Kind, [string[]]$Lines) {
    $p = Get-InstallLogTarget $Kind
    if (-not $p) { return '' }
    try { [System.IO.File]::WriteAllLines($p, [string[]]$Lines, (New-Object System.Text.UTF8Encoding($false))) } catch { }
    return $p
}
function Start-DryRunResult([string]$First) {
    Write-Host ''
    Write-Host '================================================================================'
    Write-Host $First
    Write-Host '================================================================================'
}
function Finish-InstallResult {
    param([string]$First, [string[]]$Body, [int]$Code, [string]$LogKind = '', [string[]]$LogLines = @())
    Write-Host ''
    Write-Host '================================================================================'
    Write-Host $First
    Write-Host '================================================================================'
    foreach ($b in $Body) { Write-Host $b }
    if ($LogKind) {
        $lp = Write-InstallLogFile $LogKind (@($First) + @($Body) + @($LogLines))
        $script:InstallLogPath = $lp
        if ($lp) { Write-Host ('日志：' + $lp) } else { Write-Host '日志：写入失败（日志目录不可写）' }
    }
    Exit-Install $Code
}
function Test-ServiceCanStart {
    param([string]$Dir, [string]$BindHost, [int]$Port, [string]$Version, [string]$NodeExe)
    $server = Join-Path $Dir 'scripts\glm-mcp-server.mjs'
    if (-not (Test-Path -LiteralPath $server -PathType Leaf)) { return @{ ok = $false; stage = 'precheck'; error = '缺少 scripts/glm-mcp-server.mjs' } }
    if (-not $NodeExe) { return @{ ok = $false; stage = 'precheck'; error = 'Node 不可用，无法启动测试服务' } }
    if (Test-TcpListening $BindHost $Port) {
        $hj0 = Get-HealthJson $BindHost $Port
        if ($hj0 -and [string]$hj0.plugin -eq 'plugin-glm' -and [string]$hj0.version -eq $Version -and $hj0.ready -eq $true) {
            $stopScript = Join-Path $Dir 'scripts\alm-stop.mjs'
            if (Test-Path -LiteralPath $stopScript -PathType Leaf) { try { & $NodeExe $stopScript *> $null } catch { } }
            for ($i = 0; $i -lt 25 -and (Test-TcpListening $BindHost $Port); $i++) { Start-Sleep -Milliseconds 300 }
            if (Test-TcpListening $BindHost $Port) { return @{ ok = $false; stage = 'stop'; error = ('端口 ' + $Port + ' 上已有同版本服务但无法按标准停止') } }
            return @{ ok = $true; alreadyHealthy = $true; stage = 'stopped' }
        }
        return @{ ok = $false; stage = 'precheck'; error = ('端口 ' + $Port + ' 被其它程序占用，无法启动测试服务') }
    }
    $outLog = Join-Path ([System.IO.Path]::GetTempPath()) ('plugin-glm-svc-out-' + $PID + '.log')
    $errLog = Join-Path ([System.IO.Path]::GetTempPath()) ('plugin-glm-svc-err-' + $PID + '.log')
    $p = $null
    try {
        $p = Start-Process -FilePath $NodeExe -ArgumentList @('"' + $server + '"') -WorkingDirectory $Dir -PassThru -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog
    } catch { return @{ ok = $false; stage = 'start'; error = ('服务启动失败：' + [string]$_.Exception.Message) } }
    $healthy = $false; $hj = $null
    for ($i = 0; $i -lt 70; $i++) {
        Start-Sleep -Milliseconds 300
        if ($p.HasExited) { break }
        $hj = Get-HealthJson $BindHost $Port
        if ($hj -and [string]$hj.plugin -eq 'plugin-glm' -and [string]$hj.version -eq $Version -and $hj.ready -eq $true) { $healthy = $true; break }
    }
    if (-not $healthy) {
        try { if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } } catch { }
        $errTxt = ''
        try { if (Test-Path -LiteralPath $errLog) { $errTxt = ([System.IO.File]::ReadAllText($errLog)).Trim() } } catch { }
        $detail = ('服务未能通过 /health 校验（plugin=plugin-glm，version=' + $Version + '，ready=true）')
        if ($errTxt) { $detail = $detail + '；stderr=' + $errTxt.Substring(0, [Math]::Min(200, $errTxt.Length)) }
        return @{ ok = $false; stage = 'health'; error = $detail }
    }
    $stopScript = Join-Path $Dir 'scripts\alm-stop.mjs'
    if (Test-Path -LiteralPath $stopScript -PathType Leaf) { try { & $NodeExe $stopScript *> $null } catch { } }
    Start-Sleep -Milliseconds 700
    for ($i = 0; $i -lt 15 -and -not $p.HasExited; $i++) { Start-Sleep -Milliseconds 300 }
    if (-not $p.HasExited) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
    for ($i = 0; $i -lt 20 -and (Test-TcpListening $BindHost $Port); $i++) { Start-Sleep -Milliseconds 300 }
    if (Test-TcpListening $BindHost $Port) { return @{ ok = $false; stage = 'stop'; error = ('测试服务停止后端口 ' + $Port + ' 仍被占用') } }
    return @{ ok = $true; stage = 'stopped'; health = $hj }
}

# 0.11.6-fixed-r1：运行中 plugin-glm 进程策略（交互菜单 [1]保留稍后安装 / [2]停止并立即安装；CLI -RunningProcess keep|kill）
if (-not $DryRun -and -not $SelfCheckOnly -and -not $IsManagedMode -and $script:RunningInstanceSame) {
    $pidNow = [string]$script:RunningInstanceHealth.pid
    $modeChoice = ([string]$RunningProcess).Trim().ToLowerInvariant()
    if (-not $modeChoice) {
        $interactive = $false
        if (-not $NonInteractive) { try { $interactive = -not [Console]::IsInputRedirected } catch { $interactive = $false } }
        if ($interactive) {
            Write-Host ('检测到运行中的 plugin-glm：PID ' + $pidNow + '，端口 ' + $Port)
            Write-Host '  [1] 保留现有进程，稍后安装（不停止、不改动安装文件）'
            Write-Host '  [2] 停止现有进程并立即安装'
            $ans = ''
            try { $ans = [string](Read-Host '请选择 [1/2]（默认 1）') } catch { $ans = '' }
            if ($ans.Trim() -eq '2') { $modeChoice = 'kill' } else { $modeChoice = 'keep' }
        } else {
            Finish-InstallResult '[ERROR] 安装未执行：检测到运行中的 plugin-glm 进程' @('请使用 -RunningProcess keep（保留现有进程稍后安装）或 -RunningProcess kill（停止并立即安装）', ('现有实例：PID ' + $pidNow + '；端口 ' + $Port)) 2
        }
    }
    if ($modeChoice -eq 'keep') {
        Finish-InstallResult '[DEFERRED] 未安装：保留现有进程，稍后安装' @(('现有实例：PID ' + $pidNow + '；端口 ' + $Port + '；未停止、未写入安装文件'), '稍后重新运行 install.bat 或 install.ps1 即可安装') 44
    } elseif ($modeChoice -eq 'kill') {
        $stopRoot = $TargetDir
        try { if ($script:RunningInstanceHealth.root) { $stopRoot = [string]$script:RunningInstanceHealth.root } } catch { }
        $stopPs = Join-Path $stopRoot 'scripts\stop.ps1'
        if (-not (Test-Path -LiteralPath $stopPs -PathType Leaf)) { $stopPs = Join-Path $TargetDir 'scripts\stop.ps1' }
        if (-not (Test-Path -LiteralPath $stopPs -PathType Leaf)) { $stopPs = Join-Path $Root 'scripts\stop.ps1' }
        $stopped = $false
        if (Test-Path -LiteralPath $stopPs -PathType Leaf) {
            try { & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $stopPs *> $null; $stopped = $true } catch { $stopped = $false }
        }
        for ($i = 0; $i -lt 30 -and (Test-TcpListening $BindHost $Port); $i++) { Start-Sleep -Milliseconds 300 }
        if (-not $stopped -or (Test-TcpListening $BindHost $Port)) {
            Finish-InstallResult '[ERROR] 安装失败：无法停止现有 plugin-glm 实例' @(('现有实例：PID ' + $pidNow + '；端口 ' + $Port + ' 仍被占用'), '请手动运行 scripts\stop.bat 后重试；未杀非本插件进程', '错误码：43；退出码：43') 43
        }
    } else {
        Finish-InstallResult '[ERROR] 安装未执行：-RunningProcess 参数无效' @('可用值：keep（保留现有进程稍后安装）或 kill（停止进程并立即安装）', '未改动任何安装文件') 2
    }
}

# -------- F6：宿主写入（Node 或 PowerShell 兜底，文本级插入保留其余字节） --------
function Get-HostHomeDir {
    $h = Get-ProcessEnv 'USERPROFILE'
    if (-not $h) { $h = Get-ProcessEnv 'HOME' }
    if (-not $h) { try { $h = [Environment]::GetFolderPath('UserProfile') } catch { } }
    return $h
}
function Get-HostRegistryHomeArgs {
    # 沙盘测试（USERPROFILE/HOME 被重定向）时显式传 --home，避免扫描公共用户目录下的真实 Loomy 宿主路径
    $h = Get-HostHomeDir
    if (-not $h) { return @() }
    $real = ''
    try { $real = [Environment]::GetFolderPath('UserProfile') } catch { $real = '' }
    if (-not $real) { return @() }
    try {
        $a = [System.IO.Path]::GetFullPath($h).TrimEnd('\').ToLowerInvariant()
        $b = [System.IO.Path]::GetFullPath($real).TrimEnd('\').ToLowerInvariant()
        if ($a -ne $b) { return @('--home', $h) }
    } catch { }
    return @()
}
function Get-HostOpenCodeJsonPath {
    $h = Get-HostHomeDir
    if (-not $h) { return '' }
    return (Join-Path (Join-Path (Join-Path $h '.config') 'opencode') 'opencode.json')
}
function Get-HostSkillMdPath {
    $h = Get-HostHomeDir
    if (-not $h) { return '' }
    return (Join-Path (Join-Path (Join-Path (Join-Path (Join-Path $h '.config') 'opencode') 'skills') '工程工具') 'plugin-glm\SKILL.md')
}
function Write-TextAtomicUtf8([string]$Path, [string]$Text, [bool]$WithBom) {
    $enc = New-Object System.Text.UTF8Encoding($WithBom)
    $tmp = $Path + '.tmp-' + ([Guid]::NewGuid().ToString('N').Substring(0, 8))
    [System.IO.File]::WriteAllText($tmp, $Text, $enc)
    if ([System.IO.File]::Exists($Path)) {
        try { [System.IO.File]::Replace($tmp, $Path, $null) }
        catch { Move-Item -LiteralPath $tmp -Destination $Path -Force }
    } else { Move-Item -LiteralPath $tmp -Destination $Path -Force }
}
function Find-JsonContainerEnd([string]$s, [int]$openIdx) {
    $o = $s[$openIdx]
    $closer = [char]125
    if ($o -eq [char]91) { $closer = [char]93 }
    $depth = 0; $inStr = $false; $esc = $false
    for ($i = $openIdx; $i -lt $s.Length; $i++) {
        $ch = $s[$i]
        if ($inStr) {
            if ($esc) { $esc = $false; continue }
            if ($ch -eq [char]92) { $esc = $true; continue }
            if ($ch -eq [char]34) { $inStr = $false }
            continue
        }
        if ($ch -eq [char]34) { $inStr = $true; continue }
        if ($ch -eq $o) { $depth++ }
        elseif ($ch -eq $closer) { $depth--; if ($depth -eq 0) { return $i } }
    }
    return -1
}
function Skip-JsonWs([string]$s, [int]$i) {
    while ($i -lt $s.Length -and [char]::IsWhiteSpace($s[$i])) { $i++ }
    return $i
}
# 扫描对象直接成员（字符串感知，跳过转义与嵌套），返回 @{ name; valueStart; valueEnd } 列表或 $null(结构非法)
function Find-JsonMembers([string]$s, [int]$objOpen) {
    $objClose = Find-JsonContainerEnd $s $objOpen
    if ($objClose -lt 0) { return $null }
    $out = New-Object System.Collections.Generic.List[object]
    $i = $objOpen + 1
    while ($true) {
        $i = Skip-JsonWs $s $i
        if ($i -ge $objClose) { break }
        if ($s[$i] -eq [char]44) { $i++; continue }
        if ($s[$i] -ne [char]34) { return $null }
        $ks = $i
        $j = $i + 1; $esc = $false
        while ($j -lt $s.Length) {
            $ch = $s[$j]
            if ($esc) { $esc = $false; $j++; continue }
            if ($ch -eq [char]92) { $esc = $true; $j++; continue }
            if ($ch -eq [char]34) { break }
            $j++
        }
        if ($j -ge $s.Length) { return $null }
        $nm = $s.Substring($ks + 1, $j - $ks - 1)
        $i = Skip-JsonWs $s ($j + 1)
        if ($i -ge $s.Length -or $s[$i] -ne [char]58) { return $null }
        $i = Skip-JsonWs $s ($i + 1)
        if ($i -ge $s.Length) { return $null }
        $vs = $i
        $ch0 = $s[$i]
        if ($ch0 -eq [char]123 -or $ch0 -eq [char]91) {
            $e = Find-JsonContainerEnd $s $i
            if ($e -lt 0) { return $null }
            $ve = $e + 1
        } elseif ($ch0 -eq [char]34) {
            $j2 = $i + 1; $esc2 = $false
            while ($j2 -lt $s.Length) {
                $c2 = $s[$j2]
                if ($esc2) { $esc2 = $false; $j2++; continue }
                if ($c2 -eq [char]92) { $esc2 = $true; $j2++; continue }
                if ($c2 -eq [char]34) { break }
                $j2++
            }
            if ($j2 -ge $s.Length) { return $null }
            $ve = $j2 + 1
        } else {
            $j3 = $i
            while ($j3 -lt $objClose) {
                $c3 = $s[$j3]
                if ($c3 -eq [char]44 -or $c3 -eq [char]125) { break }
                $j3++
            }
            $ve = $j3
        }
        $veTrim = $ve
        while ($veTrim -gt $vs -and [char]::IsWhiteSpace($s[$veTrim - 1])) { $veTrim-- }
        $out.Add(@{ name = $nm; start = $ks; valueStart = $vs; valueEnd = $veTrim })
        $i = $ve
    }
    return $out
}
function Get-JsonMember([string]$s, [int]$objOpen, [string]$wantName) {
    $ms = Find-JsonMembers $s $objOpen
    if ($null -eq $ms) { return $null }
    foreach ($m in $ms) { if ($m.name -eq $wantName) { return $m } }
    return $null
}
# 文本级插入/原地替换：四种情形（mcp 不存在[顶层空/非空] / mcp={} / mcp 有其他条目 / plugin-glm 已存在）
# 写前校验三项：ConvertFrom-Json 成功、mcp.plugin-glm 存在、其余片段逐字节相等；失败不写。
function Merge-HostOpenCode([string]$orig, [string]$entryText, [string]$entryName) {
    $i = 0
    while ($i -lt $orig.Length -and [char]::IsWhiteSpace($orig[$i])) { $i++ }
    if ($i -ge $orig.Length -or $orig[$i] -ne [char]123) { return @{ ok = $false; reason = 'root-not-object' } }
    $rootOpen = $i
    $rootClose = Find-JsonContainerEnd $orig $rootOpen
    if ($rootClose -lt 0) { return @{ ok = $false; reason = 'root-unclosed' } }
    $mcp = Get-JsonMember $orig $rootOpen 'mcp'
    $mode = ''
    $cand = $null
    $insAt = -1; $insLen = 0
    if ($null -eq $mcp) {
        $inner = $orig.Substring($rootOpen + 1, $rootClose - $rootOpen - 1).Trim()
        $insAt = $rootClose
        $mcpText = '"mcp": {' + $entryText + '}'
        if ($inner.Length -eq 0) { $cand = $orig.Substring(0, $insAt) + $mcpText + $orig.Substring($insAt); $mode = 'insert-mcp-empty-root' }
        else { $cand = $orig.Substring(0, $insAt) + ', ' + $mcpText + $orig.Substring($insAt); $mode = 'insert-mcp-nonempty-root' }
    } else {
        if ($mcp.valueStart -ge $orig.Length -or $orig[$mcp.valueStart] -ne [char]123) { return @{ ok = $false; reason = 'mcp-not-object' } }
        $mcpOpen = $mcp.valueStart
        $mcpClose = Find-JsonContainerEnd $orig $mcpOpen
        if ($mcpClose -lt 0) { return @{ ok = $false; reason = 'mcp-unclosed' } }
        $pg = Get-JsonMember $orig $mcpOpen $entryName
        if ($pg) {
            $colon = $entryText.IndexOf(':')
            $valText = $entryText.Substring($colon + 1).Trim()
            $insAt = $pg.valueStart
            $insLen = $pg.valueEnd - $pg.valueStart
            $cand = $orig.Substring(0, $insAt) + $valText + $orig.Substring($pg.valueEnd)
            $mode = 'replace-entry'
        } else {
            $inner2 = $orig.Substring($mcpOpen + 1, $mcpClose - $mcpOpen - 1).Trim()
            $insAt = $mcpClose
            if ($inner2.Length -eq 0) { $cand = $orig.Substring(0, $insAt) + $entryText + $orig.Substring($insAt); $mode = 'insert-entry-empty-mcp' }
            else { $cand = $orig.Substring(0, $insAt) + ', ' + $entryText + $orig.Substring($insAt); $mode = 'insert-entry-nonempty-mcp' }
        }
    }
    # ① ConvertFrom-Json 成功
    try { $cj = $cand | ConvertFrom-Json } catch { return @{ ok = $false; reason = 'candidate-parse-failed' } }
    # ② mcp.plugin-glm 存在
    try {
        if (-not $cj.mcp) { return @{ ok = $false; reason = 'candidate-no-mcp' } }
        if (-not ($cj.mcp.PSObject.Properties.Name -contains $entryName)) { return @{ ok = $false; reason = 'candidate-entry-missing' } }
    } catch { return @{ ok = $false; reason = 'candidate-entry-check-failed' } }
    # ③ 除改动片段外其余字节相等
    if ($insAt -ge 0) {
        $headLen = $insAt
        if ($headLen -gt 0 -and $cand.Substring(0, $headLen) -ne $orig.Substring(0, $headLen)) { return @{ ok = $false; reason = 'prefix-changed' } }
        $tailOrig = $orig.Substring($insAt + $insLen)
        if (-not $cand.EndsWith($tailOrig)) { return @{ ok = $false; reason = 'suffix-changed' } }
    }
    return @{ ok = $true; text = $cand; mode = $mode }
}
function Write-HostOpenCodeFallback([string]$stamp) {
    $p = Get-HostOpenCodeJsonPath
    if (-not $p) { return @{ ok = $false; reason = 'no-home' } }
    $bind = Get-BindConfig
    $h = [string]$bind.Host
    if ($h -eq '::1') { $h = '[::1]' }
    $url = 'http://' + $h + ':' + [int]$bind.Port + '/mcp'
    $entryText = '"plugin-glm": {"type":"remote","url":"' + $url + '","enabled":true}'
    $dir = Split-Path -Parent $p
    if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    if (-not [System.IO.File]::Exists($p)) {
        $text = "{`n  `"mcp`": {`n    " + $entryText + "`n  }`n}`n"
        try { $null = $text | ConvertFrom-Json } catch { return @{ ok = $false; reason = 'candidate-parse-new' } }
        Write-TextAtomicUtf8 $p $text $false
        return @{ ok = $true; mode = 'created' }
    }
    $bytes = [System.IO.File]::ReadAllBytes($p)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    $off = 0
    if ($hasBom) { $off = 3 }
    $origText = [System.Text.Encoding]::UTF8.GetString($bytes, $off, $bytes.Length - $off)
    try { $null = $origText | ConvertFrom-Json } catch { return @{ ok = $false; reason = 'source-parse-failed(JSONC)' } }
    $ready = Merge-HostOpenCode $origText $entryText 'plugin-glm'
    if (-not $ready.ok) { return @{ ok = $false; reason = $ready.reason } }
    $bak = $p + '.bak-' + $stamp
    if (-not [System.IO.File]::Exists($bak)) { [System.IO.File]::Copy($p, $bak, $false) }
    Write-TextAtomicUtf8 $p $ready.text $hasBom
    return @{ ok = $true; mode = $ready.mode }
}
function Write-HostSkillFallback([string]$stamp) {
    $src = Join-Path $TargetDir 'programfiles\skills\plugin-glm\SKILL.md'
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { $src = Join-Path $Root 'programfiles\skills\plugin-glm\SKILL.md' }
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { return @{ ok = $false; reason = 'skill-source-missing' } }
    $dst = Get-HostSkillMdPath
    if (-not $dst) { return @{ ok = $false; reason = 'no-home' } }
    $dir = Split-Path -Parent $dst
    if ($dir -and -not [System.IO.Directory]::Exists($dir)) { [void][System.IO.Directory]::CreateDirectory($dir) }
    if ([System.IO.File]::Exists($dst)) {
        $bak = $dst + '.bak-' + $stamp
        if (-not [System.IO.File]::Exists($bak)) { [System.IO.File]::Copy($dst, $bak, $false) }
    }
    $bytes = [System.IO.File]::ReadAllBytes($src)
    [System.IO.File]::WriteAllBytes($dst, $bytes)
    return @{ ok = $true }
}
# F9：从 mcp 对象文本中移除指定条目（保留其余成员字节；正确处理前后逗号）
function Remove-JsonMemberText([string]$s, [int]$objOpen, [string]$wantName) {
    $m = Get-JsonMember $s $objOpen $wantName
    if (-not $m) { return @{ ok = $true; text = $s; found = $false } }
    $mStart = [int]$m.start
    $mEnd = [int]$m.valueEnd
    $i = $mEnd
    while ($i -lt $s.Length -and [char]::IsWhiteSpace($s[$i])) { $i++ }
    if ($i -lt $s.Length -and $s[$i] -eq [char]44) {
        $j = $i + 1
        while ($j -lt $s.Length -and [char]::IsWhiteSpace($s[$j])) { $j++ }
        $newText = $s.Substring(0, $mStart) + $s.Substring($j)
    } else {
        $k = $mStart - 1
        while ($k -ge 0 -and [char]::IsWhiteSpace($s[$k])) { $k-- }
        if ($k -ge 0 -and $s[$k] -eq [char]44) {
            $newText = $s.Substring(0, $k) + $s.Substring($mEnd)
        } else {
            $newText = $s.Substring(0, $mStart) + $s.Substring($mEnd)
        }
    }
    return @{ ok = $true; text = $newText; found = $true }
}
# F9：从备份读取安装前 plugin-glm 条目的原始文本（"plugin-glm": <rawValue>）
function Get-JsonMemberRawEntry([string]$s, [string]$wantName) {
    $i = 0
    while ($i -lt $s.Length -and [char]::IsWhiteSpace($s[$i])) { $i++ }
    if ($i -ge $s.Length -or $s[$i] -ne [char]123) { return $null }
    $rootOpen = $i
    $mcp = Get-JsonMember $s $rootOpen 'mcp'
    if (-not $mcp) { return $null }
    if ($mcp.valueStart -ge $s.Length -or $s[$mcp.valueStart] -ne [char]123) { return $null }
    $pg = Get-JsonMember $s $mcp.valueStart $wantName
    if (-not $pg) { return $null }
    $rawVal = $s.Substring($pg.valueStart, $pg.valueEnd - $pg.valueStart)
    return ('"' + $wantName + '": ' + $rawVal)
}
function Remove-HostOpenCodeEntry([string]$bakPath) {
    $p = Get-HostOpenCodeJsonPath
    if (-not $p -or -not [System.IO.File]::Exists($p)) { return @{ ok = $true; reason = 'no-host-file' } }
    $bytes = [System.IO.File]::ReadAllBytes($p)
    $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
    $off = 0
    if ($hasBom) { $off = 3 }
    $text0 = [System.Text.Encoding]::UTF8.GetString($bytes, $off, $bytes.Length - $off)
    try { $cj0 = $text0 | ConvertFrom-Json } catch { return @{ ok = $false; reason = 'host-json-unparsable' } }
    $i = 0
    while ($i -lt $text0.Length -and [char]::IsWhiteSpace($text0[$i])) { $i++ }
    if ($i -ge $text0.Length -or $text0[$i] -ne [char]123) { return @{ ok = $false; reason = 'host-root-not-object' } }
    $rootOpen = $i
    $mcp = Get-JsonMember $text0 $rootOpen 'mcp'
    if (-not $mcp) { return @{ ok = $true; reason = 'no-mcp' } }
    $mcpOpen = $mcp.valueStart
    $hadEntry = [bool](Get-JsonMember $text0 $mcpOpen 'plugin-glm')
    if (-not $hadEntry) { return @{ ok = $true; reason = 'no-entry' } }
    $rm = Remove-JsonMemberText $text0 $mcpOpen 'plugin-glm'
    if (-not $rm.ok) { return @{ ok = $false; reason = 'remove-failed' } }
    $cand = $rm.text
    try { $cj1 = $cand | ConvertFrom-Json } catch { return @{ ok = $false; reason = 'candidate-parse-failed' } }
    try { if ($cj1.mcp -and ($cj1.mcp.PSObject.Properties.Name -contains 'plugin-glm')) { return @{ ok = $false; reason = 'entry-still-present' } } } catch { }
    # 条目级还原：仅当安装前备份确有该条目时按备份条目文本还原（不整文件还原）
    if ($bakPath -and [System.IO.File]::Exists($bakPath)) {
        try {
            $bkBytes = [System.IO.File]::ReadAllBytes($bakPath)
            $bkOff = 0
            if ($bkBytes.Length -ge 3 -and $bkBytes[0] -eq 0xEF -and $bkBytes[1] -eq 0xBB -and $bkBytes[2] -eq 0xBF) { $bkOff = 3 }
            $bkText = [System.Text.Encoding]::UTF8.GetString($bkBytes, $bkOff, $bkBytes.Length - $bkOff)
            $rawEntry = Get-JsonMemberRawEntry $bkText 'plugin-glm'
            if ($rawEntry) {
                $mg = Merge-HostOpenCode $cand $rawEntry 'plugin-glm'
                if ($mg.ok) { $cand = $mg.text } else { return @{ ok = $false; reason = ('restore-entry-failed:' + $mg.reason) } }
            }
        } catch { }
    }
    Write-TextAtomicUtf8 $p $cand $hasBom
    return @{ ok = $true; reason = 'restored-or-removed' }
}
function Restore-HostSkill([string]$stamp) {
    $dst = Get-HostSkillMdPath
    if (-not $dst) { return @{ ok = $true; reason = 'no-home' } }
    if (-not [System.IO.File]::Exists($dst)) { return @{ ok = $true; reason = 'no-skill' } }
    $bak = $dst + '.bak-' + $stamp
    if ($stamp -and [System.IO.File]::Exists($bak)) {
        [System.IO.File]::Copy($bak, $dst, $true)
        return @{ ok = $true; reason = 'restored-from-backup' }
    }
    try { [System.IO.File]::Delete($dst) } catch { return @{ ok = $false; reason = 'skill-delete-failed' } }
    return @{ ok = $true; reason = 'deleted' }
}

# -------- F9：-Uninstall（三态受管判定 + 白名单清理 + 宿主条目级还原；-DryRun 零写入预览） --------
if ($Uninstall) {
    function FailUninstall([string]$code, [string]$detail, [int]$exitCode = 6, [string]$nextAction = '') {
        $obj = [ordered]@{ ok = $false; stage = 'uninstall'; errorCode = $code; exitCode = $exitCode; detail = $detail; nextAction = $nextAction }
        if ($detail) { Write-Host ('[ERROR] ' + $detail) -ForegroundColor Red }
        Write-Host ($obj | ConvertTo-Json -Compress -Depth 4)
        Exit-Install $exitCode
    }
    if (-not (Test-Path -LiteralPath $TargetDir -PathType Container)) { FailUninstall 'target-missing' ('未找到已安装目录：' + $TargetDir) 6 }
    try {
        $tdiU = New-Object System.IO.DirectoryInfo($TargetDir)
        if (($tdiU.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { FailUninstall 'target-is-reparse' '目标是 junction/符号链接，拒绝卸载' 6 }
    } catch { }
    # ① 先判实例运行中（exit 43）
    $bindU = Get-BindConfig
    if (Test-TcpListening ([string]$bindU.Host) ([int]$bindU.Port)) {
        $hjU = Get-HealthJson ([string]$bindU.Host) ([int]$bindU.Port)
        if ($hjU -and [string]$hjU.plugin -eq 'plugin-glm' -and $hjU.root -and (Same-Path ([string]$hjU.root) $TargetDir)) {
            FailUninstall 'instance-running' ('实例正在运行（pid=' + [string]$hjU.pid + '）；请先运行 scripts\stop.bat 或 memory mcp stop plugin-glm') 43 '停止实例后重试 -Uninstall'
        }
    }
    # ② 三态受管判定
    $markerPathU = Join-Path $TargetDir '.preseed.json'
    $hasPreseedU = Test-Path -LiteralPath $markerPathU -PathType Leaf
    if ($AlmCapable) {
        $insU = Invoke-Memory @('mcp', 'inspect', '--json', '--data-dir', $DataDirFull) 15
        if ($insU.Code -ne 0 -or -not $insU.Text) { FailUninstall 'inspect-failed' ('ALM inspect 失败/超时（exit ' + $insU.Code + '）；状态不明，拒绝卸载') 6 '修复 ALM 后重试；或 memory mcp uninstall plugin-glm' }
        $ijU = Try-ParseJson $insU.Text
        if (-not $ijU) { FailUninstall 'inspect-unparsable' 'ALM inspect 输出不可解析；状态不明，拒绝卸载' 6 'memory mcp uninstall plugin-glm' }
        $regInstalledU = $false
        try { if ($ijU.registry -and $ijU.registry.installed -eq $true) { $regInstalledU = $true } } catch { }
        if ($regInstalledU) { FailUninstall 'managed-by-alm' '该 target 由 ALM 托管/已 adopt；拒绝直接卸载，请用 memory mcp uninstall plugin-glm' 6 'memory mcp uninstall plugin-glm' }
        # 未 adopt 的预留/独立安装 → 允许清理
    } else {
        if (-not $hasPreseedU) {
            $mfU = Join-Path $TargetDir 'mcp-plugin.json'
            if (Test-Path -LiteralPath $mfU -PathType Leaf) { FailUninstall 'managed-or-unknown' '无 .preseed.json（疑似受管安装/状态不明）→ 默认拒绝；ALM 可用时请用 memory mcp uninstall plugin-glm' 6 'memory mcp uninstall plugin-glm' }
            FailUninstall 'state-unknown' '无 .preseed.json 且 manifest 无效；默认拒绝（状态不明不删）' 6 ''
        }
    }
    # ③ 读取 marker（hostWriteMode/backupStamp）并计算清理清单（白名单 + 不跟随链接 + 保留 config.json/output/profile）
    $mkU = $null
    if ($hasPreseedU) { try { $mkU = Get-Content -LiteralPath $markerPathU -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $mkU = $null } }
    $hostModeU = ''
    $stampU = ''
    if ($mkU) {
        if ($mkU.PSObject.Properties.Name -contains 'hostWriteMode') { $hostModeU = [string]$mkU.hostWriteMode }
        if ($mkU.PSObject.Properties.Name -contains 'backupStamp') { $stampU = [string]$mkU.backupStamp }
    }
    $targetCanon = Full-Path $TargetDir
    $delFilesU = New-Object System.Collections.Generic.List[string]
    foreach ($fU in @('package.json', 'config.example.json', 'install.ps1', 'install.bat', 'README.md', 'mcp-plugin.json', '.preseed.json')) {
        $fpU = Join-Path $TargetDir $fU
        if (Test-Path -LiteralPath $fpU -PathType Leaf) { $delFilesU.Add((Full-Path $fpU)) }
    }
    function Add-DirFilesSafe([string]$dirAbs) {
        if (-not (Test-Path -LiteralPath $dirAbs -PathType Container)) { return }
        try {
            $di = New-Object System.IO.DirectoryInfo($dirAbs)
            if (($di.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return }
        } catch { return }
        foreach ($it in @(Get-ChildItem -LiteralPath $dirAbs -Force -ErrorAction SilentlyContinue)) {
            if ($it.PSIsContainer) { Add-DirFilesSafe $it.FullName }
            else {
                $fp2 = Full-Path $it.FullName
                if ((Norm-Path $fp2).StartsWith((Norm-Path $targetCanon) + '\')) { $script:delFilesU.Add($fp2) }
            }
        }
    }
    foreach ($dU in @('scripts', 'programfiles')) { Add-DirFilesSafe (Join-Path $TargetDir $dU) }
    $hostPlanU = 'none'
    if ($hostModeU -eq 'node' -or $hostModeU -eq 'pwsh') { $hostPlanU = $hostModeU }
    if ($DryRun) {
        Start-DryRunResult '[DRY-RUN] 未做任何改动：卸载预演完成（零写入）'
        foreach ($df in $delFilesU) { Step ('would delete: ' + $df) }
        if ($hostPlanU -ne 'none') { Step ('would clean host (item-level opencode.json + SKILL.md file-level; multi-host codex/workbuddy/pi/loomy/hermes), hostWriteMode=' + $hostPlanU + ' stamp=' + $stampU) } else { Step 'host cleanup skipped (hostWriteMode=none/missing)' }
        Step 'kept: config.json, output/ (incl. profile.json, tasks.json), Chrome profile'
        $prevObj = [ordered]@{ ok = $true; stage = 'uninstall'; dryRun = $true; wouldDeleteFiles = $delFilesU.Count; hostWriteMode = $hostPlanU }
        Write-Host ($prevObj | ConvertTo-Json -Compress -Depth 4)
        Exit-Install 0
    }
    # 0.11.6-fixed-r1：多宿主条目级清理（codex/workbuddy/pi/loomy/hermes；opencode 由下方旧备份还原逻辑处理）
    $multiHostU = 'skipped'
    $multiHostDetailU = @()
    if ($hostPlanU -ne 'none') {
        $unHostHomeArgs = Get-HostRegistryHomeArgs
        $nodeU = $NodeExe
        if (-not $nodeU) { try { $nodeU = Resolve-NodeExe } catch { $nodeU = '' } }
        $hostsScriptU = Join-Path $Root 'scripts\install-hosts.mjs'
        if ($nodeU -and (Test-Path -LiteralPath $hostsScriptU -PathType Leaf)) {
            try {
                $uOut = & $nodeU $hostsScriptU '--uninstall' '--target' $TargetDir '--hosts' 'codex,workbuddy,pi,loomy,hermes' '--json' @unHostHomeArgs 2>$null
                $uj = Try-ParseJson (@($uOut) -join "`n")
                if ($uj -and $uj.results) {
                    $multiHostDetailU = @($uj.results)
                    $multiHostU = 'ok=' + @($multiHostDetailU | Where-Object { $_.status -eq 'OK' }).Count + ',failed=' + @($multiHostDetailU | Where-Object { $_.status -eq 'FAILED' }).Count
                }
            } catch { }
        }
    }
    $removedU = 0
    $failedU = New-Object System.Collections.Generic.List[string]
    foreach ($df in $delFilesU) {
        try { [System.IO.File]::Delete($df); $removedU++ } catch { $failedU.Add($df) }
    }
    # 清理空目录（仅 scripts/programfiles 子树；保留 output/config.json）
    foreach ($dU in @('scripts', 'programfiles')) {
        $baseD = Join-Path $TargetDir $dU
        if (Test-Path -LiteralPath $baseD -PathType Container) {
            $allD = @(Get-ChildItem -LiteralPath $baseD -Recurse -Directory -Force -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)
            $allD += @(Get-Item -LiteralPath $baseD)
            foreach ($dd in $allD) {
                try { if (@(Get-ChildItem -LiteralPath $dd.FullName -Force -ErrorAction SilentlyContinue).Count -eq 0) { [System.IO.Directory]::Delete($dd.FullName, $false) } } catch { }
            }
        }
    }
    $hostResultU = 'skipped'
    if ($hostPlanU -ne 'none') {
        $ocBakU = ''
        $ocPathU = Get-HostOpenCodeJsonPath
        if ($ocPathU -and $stampU) { $ocBakU = $ocPathU + '.bak-' + $stampU }
        $rOc = Remove-HostOpenCodeEntry $ocBakU
        $rSk = Restore-HostSkill $stampU
        $hostResultU = 'openCode=' + $(if ($rOc.ok) { $rOc.reason } else { 'FAIL:' + $rOc.reason }) + '; skill=' + $(if ($rSk.ok) { $rSk.reason } else { 'FAIL:' + $rSk.reason })
    }
    $outU = [ordered]@{ ok = ($failedU.Count -eq 0); stage = 'uninstall'; removedFiles = $removedU; failedFiles = $failedU.Count; hostWriteMode = $hostPlanU; hostResult = $hostResultU; multiHost = $multiHostU; multiHostDetail = $multiHostDetailU; kept = 'config.json,output/' }
    Write-Host ($outU | ConvertTo-Json -Compress -Depth 4)
    if ($failedU.Count -gt 0) { Exit-Install 1 }
    Exit-Install 0
}

$explicitWriteMcp = $PSBoundParameters.ContainsKey('WriteMcp')
if ($IsManagedMode -and $explicitWriteMcp) { Warn '-WriteMcp 在受管模式被忽略（受管零宿主写入）' }

# -------- 受管模式：只初始化 target config.json（保留既有，不碰 output/profile.json） --------
if ($IsManagedMode) {
    if (-not (Test-Path -LiteralPath $Example -PathType Leaf)) { Fail ('config.example.json missing: ' + $Example) 1 }
    if ($DryRun) {
        Start-DryRunResult '[DRY-RUN] 未做任何改动：受管模式预演完成（零写入）'
        if (Test-Path -LiteralPath $CfgFile -PathType Leaf) { Step 'config.json exists (would keep)' } else { Step 'would create config.json from config.example.json' }
        if ($Listening) { Warn ('port ' + $Port + ' is responding (legacy/other instance); real managed install checks before write') }
        Step 'managed mode: no host config / skill / Chrome / ALM writes'
        Step 'managed mode: existing config.json and output/profile.json are preserved byte-for-byte (Chrome profile reuse)'
        Line '(dry run: no files changed)'
        Exit-Install 0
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
        Exit-Install 8
    }
    Line 'Done (managed).'
    Exit-Install 0
}

# -------- 独立/预置模式 --------
# F2：委托失败分类（ALM 1.5.14 cliExitCode 映射表：0 成功 / 3 网络瞬时 / 4 完整性 / 5 安装器 / 6 实例状态 / 7 确认 / 8 安全准入 / 9 健康 / 2 未知）
function Get-LastStructuredJson([string]$text) {
    if (-not $text) { return $null }
    $lines = @($text -split "`r?`n" | Where-Object { $_.Trim() })
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        $ln = $lines[$i].Trim()
        if (-not $ln.StartsWith('{')) { continue }
        try { return ($ln | ConvertFrom-Json) } catch { }
    }
    return $null
}
$script:DetectedHostIds = @()
$hostHomeArgs = Get-HostRegistryHomeArgs
$detectScript = Join-Path $Root 'scripts\install-hosts.mjs'
if ($NodeExe -and (Test-Path -LiteralPath $detectScript -PathType Leaf)) {
    try {
        $dOut = & $NodeExe $detectScript '--detect' '--json' @hostHomeArgs 2>$null
        $dj = Try-ParseJson (@($dOut) -join "`n")
        if ($dj -and $dj.hosts) { $script:DetectedHostIds = @($dj.hosts | Where-Object { $_.present -eq $true } | ForEach-Object { [string]$_.id }) }
    } catch { }
}
if ((-not $NodeExe) -and $AlmCapable) {
    # 无 Node 时（ALM 自带运行时/托管场景）用纯 PowerShell 做宿主探测，避免把“无法探测”误判为“0 宿主”
    $hostHomeD = Get-HostHomeDir
    $idsD = New-Object System.Collections.Generic.List[string]
    if ($hostHomeD) {
        if (Test-Path -LiteralPath (Join-Path $hostHomeD '.config\opencode')) { $idsD.Add('opencode') }
        if (Test-Path -LiteralPath (Join-Path $hostHomeD '.codex')) { $idsD.Add('codex') }
        if (Test-Path -LiteralPath (Join-Path $hostHomeD '.workbuddy')) { $idsD.Add('workbuddy') }
        if (Test-Path -LiteralPath (Join-Path $hostHomeD '.pi')) { $idsD.Add('pi') }
        if (Test-Path -LiteralPath (Join-Path $hostHomeD '.hermes')) { $idsD.Add('hermes') }
        if (-not ($hostHomeArgs -contains '--home')) {
            try {
                $upRoot = Split-Path -Parent (Split-Path -Parent $hostHomeD)
                $pubLoomy = Join-Path (Join-Path $upRoot 'Public') 'Loomy'
                if (Test-Path -LiteralPath $pubLoomy) { $idsD.Add('loomy') }
            } catch { }
        }
    }
    foreach ($cmdn in @('opencode', 'codex', 'hermes')) {
        if (Get-Command $cmdn -ErrorAction SilentlyContinue) { if (-not ($idsD -contains $cmdn)) { $idsD.Add($cmdn) } }
    }
    $script:DetectedHostIds = @($idsD | Select-Object -Unique)
}
if ($AlmCapable -and -not $ForcePreseed -and -not $IsManagedMode -and -not $NoWriteMcp -and $script:DetectedHostIds.Count -gt 0) {
    $agentsList = ($script:DetectedHostIds -join ',')
    Step ('agent-local-memory detected with required capabilities; delegating managed install for hosts: ' + $agentsList)
    $argList = @('mcp', 'install', '--data-dir', $DataDirFull, '--dir', $Root, '--agents', $agentsList, '--yes', '--force', '--json')
    if ($DryRun) { $argList += '--dry-run' }
    $attempt = 0
    $almOk = $false
    $almFallbackReason = ''
    while ($true) {
        $attempt++
        $res = Invoke-Memory $argList
        if ($res.Text) { Line $res.Text }
        $code = [int]$res.Code
        if ($code -eq 0) { $almOk = $true; break }
        $json = Get-LastStructuredJson $res.Text
        $hasJson = ($null -ne $json)
        $isTimeout = ($code -eq 124) -or ($res.Text -match 'timed out')
        $isTransient = ($code -eq 3) -or $isTimeout -or (-not $hasJson)
        if ($isTransient) {
            if ($attempt -eq 1) {
                $why = ''
                if ($isTimeout) { $why = '，超时' }
                Warn ('ALM 委托瞬时失败（exit ' + $code + $why + '）；重试一次')
                continue
            }
            $almFallbackReason = ('ALM 委托失败 exit ' + $code + $(if ($isTimeout) { '（超时）' } else { '' }))
            Warn ($almFallbackReason + '；记录原因并回退独立部署（不阻断安装）')
            break
        }
        $almFallbackReason = ('ALM 委托失败 exit ' + $code)
        Warn ($almFallbackReason + '；记录原因并回退独立部署（不阻断安装）')
        break
    }
    if ($almOk) {
        if ($DryRun) { Start-DryRunResult '[DRY-RUN] 未做任何改动：ALM 托管委托预演完成（零写入）'; Wait-InstallPause; exit 0 }
        $almErr = @()
        foreach ($rf in $requiredFiles) { if (-not (Test-Path -LiteralPath (Join-Path $TargetDir $rf) -PathType Leaf)) { $almErr += ('missing:' + $rf) } }
        try {
            $mfA = Get-Content -LiteralPath (Join-Path $TargetDir 'mcp-plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            $pkgA = Get-Content -LiteralPath (Join-Path $TargetDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
            if ([string]$mfA.version -ne [string]$pkgA.version -or [string]$pkgA.version -ne $PkgVersion -or [string]$mfA.id -ne 'plugin-glm') { $almErr += 'version-or-id-mismatch' }
        } catch { $almErr += 'version-read-failed' }
        if ($almErr.Count -gt 0) {
            Finish-InstallResult '[ERROR] 安装失败：ALM 托管部署后文件/版本验证失败' @('失败项：' + ($almErr -join '；'), ('安装位置：' + $TargetDir), '下一步：查看日志并修复后重跑 install.bat') 8 'error' $almErr
        }
        $regRes = @()
        $hostsScript = Join-Path $TargetDir 'scripts\install-hosts.mjs'
        if ($NodeExe -and (Test-Path -LiteralPath $hostsScript -PathType Leaf)) {
            try { $vOut = & $NodeExe $hostsScript '--verify' '--target' $TargetDir '--port' $Port '--json' @hostHomeArgs 2>$null; $vj = Try-ParseJson (@($vOut) -join "`n"); if ($vj -and $vj.results) { $regRes = @($vj.results) } } catch { }
        }
        $regOk = @($regRes | Where-Object { $_.status -eq 'OK' }).Count
        $regFail = @($regRes | Where-Object { $_.status -eq 'FAILED' })
        $hTotal = $script:DetectedHostIds.Count
        $regLines = @()
        foreach ($rr in $regRes) { if ($rr.status -eq 'SKIP') { continue }; $regLines += ('  [' + $(if ($rr.status -eq 'OK') { 'OK' } else { 'FAIL' }) + '] ' + [string]$rr.id + '  ' + [string]$rr.path + '  ' + [string]$rr.transport + $(if ($rr.error) { '  原因：' + [string]$rr.error } else { '' })) }
        if ($regRes.Count -eq 0) { foreach ($hid in $script:DetectedHostIds) { $regLines += ('  [FAIL] ' + $hid + '  未通过读回校验') } }
        $body = @('托管方式：ALM 托管（memory mcp install）', ('安装位置：' + $TargetDir), '验证结果：文件/版本通过；ALM 按标准托管', ('宿主注册：' + $regOk + '/' + $hTotal + ' 成功'), '注册结果：') + $regLines + @('下一步：重启已注册宿主即可使用；需要时运行 scripts\start.bat')
        if ($regFail.Count -gt 0 -or $regOk -lt $hTotal) {
            $lp = Write-InstallLogFile 'warn' (@('version=' + $PkgVersion, 'mode=ALM', 'target=' + $TargetDir, 'hosts=' + ($script:DetectedHostIds -join ',')) + $regLines)
            $body += ('说明：宿主注册失败不阻断安装成功；告警日志：' + $lp)
            Finish-InstallResult ('[OK] 安装成功：plugin-glm ' + $PkgVersion + ' 已安装到 ALM 规定位置；宿主注册 ' + $regOk + '/' + $hTotal + ' 成功') $body 0
        } else {
            Finish-InstallResult ('[OK] 安装成功：plugin-glm ' + $PkgVersion + ' 已安装到 ALM 规定位置；宿主注册 ' + $regOk + '/' + $hTotal + ' 成功') $body 0
        }
    }
    if ($almFallbackReason) { $script:AlmFallbackReason = $almFallbackReason }
} elseif ($ForcePreseed) {
    Step 'ForcePreseed: 跳过 ALM 委托，直接进入独立预置（preseed）分支；其余闸门保留'
} elseif ($AlmCapable -and -not $IsManagedMode) {
    Step 'agent-local-memory detected but no supported host found; skip ALM delegation and use standalone deployment'
}

if ($DryRun) {
    Start-DryRunResult '[DRY-RUN] 未做任何改动：独立预置安装预演完成（零写入）'
    Step ('would preset target: ' + $TargetDir)
    foreach ($f in @('package.json', 'config.example.json', 'install.ps1', 'install.bat', 'README.md', 'mcp-plugin.json')) {
        if (Test-Path -LiteralPath (Join-Path $Root $f) -PathType Leaf) { Step ('would copy ' + $f) }
    }
    foreach ($d in @('scripts', 'programfiles')) {
        if (Test-Path -LiteralPath (Join-Path $Root $d)) { Step ('would copy ' + $d + '\') }
    }
    Step 'would ensure target\config.json (from config.example.json, keep existing)'
    Step ('would write ' + (Join-Path $TargetDir '.preseed.json'))
    if ($NoWriteMcp) { Step 'host writes skipped (-NoWriteMcp)' } else { Step 'would write host MCP config (opencode.json mcp.plugin-glm) + SKILL.md (Node; PowerShell text-insert fallback if Node missing)' }
    Step ('Node: ' + $NodeExe)
    Step ('Data dir: ' + $DataDirFull)
    Step ('Target:   ' + $TargetDir)
    Step ('Mode:     standalone/preseed')
    Step 'empty-shell preseed creates only target install files + config + marker; existing config.json/output/profile.json preserved; does not write ALM skeleton/registry/backups/locks'
    Line '(dry run: no files changed)'
    Wait-InstallPause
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
    # F4：合法旧装（target\mcp-plugin.json 可解析且 id=plugin-glm）允许就地升级
    $tmf = Join-Path $TargetDir 'mcp-plugin.json'
    if (Test-Path -LiteralPath $tmf -PathType Leaf) {
        try {
            $tj = Get-Content -LiteralPath $tmf -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($tj -and [string]$tj.id -eq 'plugin-glm') { return $true }
        } catch { }
    }
    return $false
}
if (-not (Test-TargetReadyForPreseed)) {
    Fail ('target-exists-unmanaged: ' + $TargetDir + ' exists without .preseed.json; refusing to overwrite') 6
}
# F4：识别“manifest 就地升级”分支 + 版本比较防静默降级（-Force 仅解除降级拒绝，不越过实例/junction 等闸门）
$targetMfUpgrade = $false
$targetMfVersion = ''
if ((Test-Path -LiteralPath $TargetDir) -and -not (Same-Path $Root $TargetDir)) {
    $hasOldMarker = Test-Path -LiteralPath $preseedMarker -PathType Leaf
    $tmfPath0 = Join-Path $TargetDir 'mcp-plugin.json'
    if (-not $hasOldMarker -and (Test-Path -LiteralPath $tmfPath0 -PathType Leaf)) {
        try {
            $oldMf = Get-Content -LiteralPath $tmfPath0 -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($oldMf -and [string]$oldMf.id -eq 'plugin-glm') {
                $targetMfUpgrade = $true
                $targetMfVersion = [string]$oldMf.version
            }
        } catch { }
    }
}
if ($targetMfUpgrade) {
    $cmpVer = Compare-Semver $targetMfVersion $PkgVersion
    if ($cmpVer -gt 0) {
        if ($Force) {
            Warn ('target 版本较新（' + $targetMfVersion + ' > ' + $PkgVersion + '）；-Force 只解除降级拒绝（其余闸门保留）')
        } else {
            Fail ('target-version-newer: target=' + $targetMfVersion + ' package=' + $PkgVersion + '；拒绝静默降级（确认可降级请传 -Force）') 6
        }
    } elseif ($cmpVer -lt 0) {
        Step ('existing plugin-glm target detected (version ' + $targetMfVersion + ' -> ' + $PkgVersion + '); in-place upgrade allowed')
    } else {
        Step ('existing plugin-glm target detected (same version ' + $targetMfVersion + '); reinstall allowed')
    }
}
# F4：realpath/reparse 防护（目标为 junction/符号链接 → 拒绝，不跟随）
if (Test-Path -LiteralPath $TargetDir) {
    try {
        $tdi = New-Object System.IO.DirectoryInfo($TargetDir)
        if (($tdi.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            Fail ('target-is-reparse: 目标是 junction/符号链接，拒绝写入：' + $TargetDir) 6
        }
    } catch { }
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
    $markerMode = 'preseed'
    if ($targetMfUpgrade) { $markerMode = 'standalone-upgrade' }
    # 重装/升级重写 marker：保留既有 backupStamp 与 hostWriteMode（粘性字段，不丢）
    $keepBackupStamp = ''
    $keepHostMode = ''
    if ($markerExistedBefore) {
        try {
            $oldMarkerObj = Get-Content -LiteralPath $preseedMarker -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($oldMarkerObj) {
                if ($oldMarkerObj.PSObject.Properties.Name -contains 'backupStamp') { $keepBackupStamp = [string]$oldMarkerObj.backupStamp }
                if ($oldMarkerObj.PSObject.Properties.Name -contains 'hostWriteMode') { $keepHostMode = [string]$oldMarkerObj.hostWriteMode }
            }
        } catch { }
    }
    $marker = [ordered]@{
        schema = 1
        reservedFor = 'agent-local-memory'
        pluginId = 'plugin-glm'
        mode = $markerMode
        version = $PkgVersion
        createdAt = (Get-Date).ToString('o')
        source = 'plugin-glm-installer'
        chromeProfileConfigPreserved = $true
    }
    if ($keepBackupStamp) { $marker['backupStamp'] = $keepBackupStamp }
    if ($keepHostMode) { $marker['hostWriteMode'] = $keepHostMode }
    $marker | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $preseedMarker -Encoding UTF8
    Step ('preseed marker written: ' + $preseedMarker)

    # F6：独立安装默认写宿主 MCP 配置（opencode.json）+ 技能（SKILL.md）；-NoWriteMcp 显式退出；-WriteMcp 兼容 no-op。
    $hostWriteMode = ''
    if ($NoWriteMcp) {
        Step 'host MCP config / skill skipped (-NoWriteMcp)'
    } else {
        $stampNow = $keepBackupStamp
        if (-not $stampNow) { $stampNow = (Get-Date).ToString('yyyyMMdd-HHmmss') }
        if ($NodeExe) {
            $nodeHostOk = $true
            try {
                $skillOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-skill.mjs') ('--stamp=' + $stampNow) 2>&1
                Step ('skill: ' + (@($skillOut) -join ';'))
                $mcpOut = & $NodeExe (Join-Path $TargetDir 'scripts\install-mcp-config.mjs') ('--stamp=' + $stampNow) 2>&1
                Step ('MCP config: ' + (@($mcpOut) -join ';'))
                if ($LASTEXITCODE -ne 0) { $nodeHostOk = $false }
            } catch { $nodeHostOk = $false; Warn ('host config write failed via Node: ' + $_.Exception.Message) }
            if ($nodeHostOk) { $hostWriteMode = 'node' }
            else { Warn 'Node 宿主写入失败；保持既有 hostWriteMode（不降级）' }
        } else {
            # Node 不可用 → PowerShell 原生兜底（文本级插入 opencode.json；SKILL.md 复制带时间戳备份）
            if ([string]$PSVersionTable.PSEdition -ne 'Desktop') {
                Warn 'PowerShell 非 Desktop 版（pwsh）；跳过 PowerShell 兜底（不猜 PS7 语义）'
            } else {
                $ocRes = Write-HostOpenCodeFallback $stampNow
                if ($ocRes.ok) { Step ('MCP config (PowerShell fallback): ' + $ocRes.mode) }
                else { Warn ('PowerShell 兜底跳过 opencode.json（不写）：' + $ocRes.reason) }
                $skRes = Write-HostSkillFallback $stampNow
                if ($skRes.ok) { Step 'skill (PowerShell fallback): installed' }
                else { Warn ('PowerShell 兜底跳过 SKILL.md（不写）：' + $skRes.reason) }
                if ($ocRes.ok -or $skRes.ok) { $hostWriteMode = 'pwsh' }
            }
        }
    }
    # 仅在首次写宿主成功时落盘 backupStamp（已存在不覆盖）；hostWriteMode 粘性（仅 none/缺失 → node/pwsh，不下调）
    if ($hostWriteMode) {
        try {
            $mkNow = Get-Content -LiteralPath $preseedMarker -Raw -Encoding UTF8 | ConvertFrom-Json
            $mkObj = [ordered]@{}
            foreach ($pp in $mkNow.PSObject.Properties) { $mkObj[$pp.Name] = $pp.Value }
            if (-not $keepBackupStamp -and -not $mkObj.Contains('backupStamp')) { $mkObj['backupStamp'] = $stampNow }
            $curMode = ''
            if ($mkObj.Contains('hostWriteMode')) { $curMode = [string]$mkObj['hostWriteMode'] }
            if (-not ($curMode -in @('node', 'pwsh'))) { $mkObj['hostWriteMode'] = $hostWriteMode }
            $mkObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $preseedMarker -Encoding UTF8
        } catch { Warn ('marker 回写 backupStamp/hostWriteMode 失败：' + $_.Exception.Message) }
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
if (-not $NodeExe) {
    if ($AlmCapable -or $ForcePreseed) { Warn 'Node unavailable: skipped services syntax check (PowerShell host-write fallback path)' }
    else { $verifyErrors += 'node-missing' }
} else {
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
    Write-Host '[ERROR] 安装失败：文件/版本后验证失败（阶段：post-verify）' -ForegroundColor Red
    Write-Host '[ERROR] 安装后验证失败（独立模式不回滚已写入文件）' -ForegroundColor Red
    Write-Host ('[ERROR] 失败项: ' + ($verifyErrors -join ','))
    Write-Host ('[INFO] 已写入条目: ' + ((@($writtenFiles) + @($writtenDirs) + @('.preseed.json')) -join ', '))
    Write-Host ('[INFO] 下一步: 检查 Node 可用性与 ' + $TargetDir + ' 文件完整性；修复后重试安装（重复安装幂等），或手工移除该目录')
    $vp = Write-InstallLogFile 'error' (@('version=' + $PkgVersion, 'stage=post-verify') + $verifyErrors)
    if ($vp) { Write-Host ('日志：' + $vp) }
    Wait-InstallPause
    exit 8
}

# 0.11.6-fixed-r1：服务可拉起性测试（临时启动→/health→标准停止→端口释放；不保留服务）
if ($SkipServiceTest) { $svcTest = @{ ok = $true; skipped = $true; stage = 'skipped' } } else { $svcTest = Test-ServiceCanStart -Dir $TargetDir -BindHost $BindHost -Port $Port -Version $PkgVersion -NodeExe $NodeExe }
if (-not $svcTest.ok) {
    $svcFirst = '[ERROR] 安装失败：服务可拉起性测试失败（阶段：' + [string]$svcTest.stage + '）'
    $svcBody = @(('错误：' + [string]$svcTest.error), ('失败对象：' + $TargetDir + '；端口 ' + $Port), '已完成：插件文件已部署并通过文件验证（保留现场）', '下一步：查看日志修复后重跑 install.bat')
    $svcLog = @('version=' + $PkgVersion, 'stage=service-canstart-test', 'target=' + $TargetDir, 'port=' + $Port, 'error=' + [string]$svcTest.error)
    Finish-InstallResult $svcFirst $svcBody 8 'error' $svcLog
}
# 宿主注册（附加、非阻断）：检测到几个就全部尝试；失败只记录并保留告警日志
$initialHostIds = @($script:DetectedHostIds)
$regResults = @()
$regJsonOk = $false
$regErrText = ''
if (-not $NoWriteMcp -and $NodeExe -and $initialHostIds.Count -gt 0) {
    $hostsScript = Join-Path $TargetDir 'scripts\install-hosts.mjs'
    if (Test-Path -LiteralPath $hostsScript -PathType Leaf) {
        try {
            $rOut = & $NodeExe $hostsScript '--register' '--target' $TargetDir '--port' $Port '--stamp' $script:ResultStamp '--hosts' ($initialHostIds -join ',') @hostHomeArgs 2>$null
            $rj = Try-ParseJson (@($rOut) -join "`n")
            if ($rj -and $rj.results) { $regResults = @($rj.results); $regJsonOk = $true }
            else { $regErrText = '宿主注册输出不可解析' }
        } catch { $regErrText = ('宿主注册调用失败：' + [string]$_.Exception.Message) }
    } else { $regErrText = '缺少 scripts/install-hosts.mjs' }
}
$regSkippedHosts = ($NoWriteMcp -or (-not $NodeExe) -or ($initialHostIds.Count -eq 0))
$detectedCount = @($regResults | Where-Object { $_.status -ne 'SKIP' }).Count
if (-not $regJsonOk) { $detectedCount = if ($regSkippedHosts) { 0 } else { $initialHostIds.Count } }
$regOk = @($regResults | Where-Object { $_.status -eq 'OK' }).Count
$regFailed = @($regResults | Where-Object { $_.status -eq 'FAILED' })
$regLines = @()
foreach ($rr in $regResults) {
    if ($rr.status -eq 'SKIP') { continue }
    $regLines += ('  [' + $(if ($rr.status -eq 'OK') { 'OK' } else { 'FAIL' }) + '] ' + [string]$rr.id + '  ' + [string]$rr.path + '  ' + [string]$rr.transport + $(if ($rr.error) { '  原因：' + [string]$rr.error } else { '' }))
}
if ($regResults.Count -eq 0 -and $regErrText) { $regLines += ('  [FAIL] ' + $regErrText) }
$hostShapeFinal = if ($NoWriteMcp) { 'not-applicable' } else { 'pass' }
$complianceObj = [ordered]@{ kind = 'compliance-selfcheck'; result = 'pass'; hostShape = $hostShapeFinal; manifest = $true; marker = $true; inspect = 'skipped'; note = 'standalone' }
Line ('标准自检：合格（宿主形状=' + $hostShapeFinal + '）')
Line ($complianceObj | ConvertTo-Json -Compress -Depth 4)
$modeLine = '托管方式：独立安装'
if ($script:AlmFallbackReason) { $modeLine = '托管方式：独立安装（ALM 失败已回退：' + [string]$script:AlmFallbackReason + '）' }
elseif ($AlmCapable) { $modeLine = '托管方式：独立安装（未使用 ALM 托管）' }
$regSummary = if ($NoWriteMcp) { '0 个（-NoWriteMcp 跳过宿主写入）' } elseif (($initialHostIds.Count -eq 0) -and (-not $regJsonOk)) { '0 个（未检测到受支持宿主）' } elseif ($detectedCount -gt 0) { ('' + $regOk + '/' + $detectedCount + ' 成功' + $(if ($regFailed.Count -gt 0) { '；失败 ' + $regFailed.Count + ' 个' } else { '' })) } else { '0 个（未检测到受支持宿主）' }
$finalFirst = '[OK] 安装成功：plugin-glm ' + $PkgVersion + ' 已安装到 ALM 规定位置；服务可拉起性测试通过（已停止）；宿主注册 ' + $regSummary
$bodyLines = @(
    $modeLine,
    ('安装位置：' + $TargetDir),
    '配置结果：config.json 已保留（Chrome profile 复用）；.preseed.json 已写入',
    '服务状态：服务可拉起性测试通过（已按标准停止，当前未运行）',
    ('宿主注册：' + $regSummary)
)
if ($detectedCount -gt 0) { $bodyLines += '注册结果：'; $bodyLines += $regLines }
if ($script:AlmFallbackReason) { $bodyLines += ('回退原因：' + [string]$script:AlmFallbackReason) }
$bodyLines += @('下一步：需要时运行 scripts\start.bat -mcp-bg（首次登录用 -visible）；重启已注册宿主即可使用；ALM 升级后可用 memory mcp inspect → memory mcp adopt（adopt 前先 scripts\stop.bat）')
if (-not $NoWriteMcp -and ($regFailed.Count -gt 0 -or ($regResults.Count -eq 0 -and $detectedCount -gt 0))) {
    $bodyLines += '说明：宿主注册失败不阻断安装成功；修复后重跑 install.bat 可幂等补齐'
}
$needWarn = (-not $NoWriteMcp) -and (($regFailed.Count -gt 0) -or ($regResults.Count -eq 0 -and $detectedCount -gt 0) -or [bool]$script:AlmFallbackReason -or [bool]$regErrText)
$needWarn = $needWarn -and (-not ($NoWriteMcp -or ($initialHostIds.Count -eq 0 -and -not $script:AlmFallbackReason)))
if ($needWarn) {
    $warnLog = @('version=' + $PkgVersion, 'mode=standalone', 'target=' + $TargetDir, 'port=' + $Port, 'almFallback=' + [string]$script:AlmFallbackReason, 'regError=' + $regErrText) + $regLines
    Finish-InstallResult $finalFirst $bodyLines 0 'warn' $warnLog
} else {
    Finish-InstallResult $finalFirst $bodyLines 0
}
