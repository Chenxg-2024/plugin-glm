param(
    [ValidateSet('visible', 'hidden')][string]$Mode = 'visible',
    [ValidateSet('auto', 'builtin', 'external')][string]$Launcher = 'auto',
    [switch]$Mcp,
    [switch]$Heal,
    [switch]$Ps,
    [switch]$Version,
    [switch]$MenuMode,
    [switch]$ProfileMenu,
    [string]$ProfileSet = '',
    [switch]$ProfileDefault,
    [switch]$ProfileStatus,
    [string]$ProfileOverride = '',
    [switch]$McpBg,
    [switch]$NoMcp,
    [switch]$StatusLine,
    [switch]$Takeover,
    [switch]$NoPrompt,
    [switch]$PromptTakeover,
    [switch]$GuardCheck,
    [ValidateSet('menu', 'visible', 'hidden', 'mcp', 'mcp-bg', 'profile', 'install', 'profile-status')][string]$RequestMode = 'visible',
    [switch]$ClientEntry,
    [int]$WaitSec = 40
)

$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here
. (Join-Path $Here 'lib\profile-default.ps1')
function Get-ProcessEnvVar([string]$Name) {
    try { return [string][Environment]::GetEnvironmentVariable($Name, 'Process') } catch { return '' }
}
function Resolve-NodeExe {
    $cands = New-Object System.Collections.Generic.List[string]
    $envNode = Get-ProcessEnvVar 'AGENT_MEMORY_NODE'
    if ($envNode) { $cands.Add($envNode) }
    $cands.Add((Join-Path $Root 'runtime\win32-x64\node.exe'))
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { $cands.Add([string]$cmd.Source) }
    foreach ($c in $cands) {
        if (-not $c) { continue }
        try {
            if (-not (Test-Path -LiteralPath $c -PathType Leaf)) { continue }
            $v = & $c -v 2>$null
            if ($LASTEXITCODE -eq 0 -and ([string]$v) -match '^v(\d+)\.') {
                if ([int]$Matches[1] -ge 18) { return $c }
            }
        } catch { }
    }
    throw 'Node.js 18+ not found (checked AGENT_MEMORY_NODE, runtime\win32-x64\node.exe, PATH)'
}
$Node = Resolve-NodeExe
$ProfileCli = Join-Path $Here 'profile.mjs'

# ---- instance guard infrastructure (must be loaded before config/profile init for -GuardCheck) ----
$LogDir = Join-Path $Root 'output'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$LogFile = Join-Path $LogDir 'start.log'
$StateFile = Join-Path $LogDir 'launcher-state.json'
$WindowPs = Join-Path $Here 'lib\window.ps1'
$ChromePs = Join-Path $Here 'lib\chrome.ps1'
. (Join-Path $Here 'lib\instance-guard.ps1')

function Write-Log([string]$Text) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
    try {
        if (Test-Path -LiteralPath $LogFile) {
            $logLen = (Get-Item -LiteralPath $LogFile -ErrorAction SilentlyContinue).Length
            if ($logLen -ge (2 * 1024 * 1024)) {
                $log2 = $LogFile + '.2'
                $log1 = $LogFile + '.1'
                try { if ([System.IO.File]::Exists($log2)) { [System.IO.File]::Delete($log2) } } catch { }
                try { if ([System.IO.File]::Exists($log1)) { [System.IO.File]::Move($log1, $log2) } } catch { }
                try { [System.IO.File]::Move($LogFile, $log1) } catch { }
            }
        }
    } catch { }
    $ok = $false
    for ($i = 0; $i -lt 4; $i++) {
        try {
            Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8 -ErrorAction Stop
            $ok = $true
            break
        } catch {
            Start-Sleep -Milliseconds (40 * ($i + 1))
        }
    }
    if ($Mode -eq 'visible') { Write-Host $line }
}

function Get-McpPortProbe {
    try {
        $raw = & $Node (Join-Path $Here 'server-ps.mjs') '--json'
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        return (($raw | Out-String) | ConvertFrom-Json)
    } catch { return $null }
}

function Get-McpHealth {
    try {
        $raw = & $Node (Join-Path $Here 'server-ps.mjs') '--json'
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        $obj = ($raw | Out-String) | ConvertFrom-Json
        if ($obj.running -and $obj.health -and $obj.health.plugin -eq 'plugin-glm' -and $obj.health.root) {
            $hr = ([string]$obj.health.root).Replace('/', '\').TrimEnd('\').ToLowerInvariant()
            $lr = ([string]$Root).Replace('/', '\').TrimEnd('\').ToLowerInvariant()
            if ($hr -eq $lr) { return $obj.health }
        }
    } catch { }
    return $null
}

function Get-PluginGuardInfo {
    $health = Get-McpHealth
    return (Get-PluginInstanceStateInfo -Root $Root -StateFile $StateFile -Health $health)
}

function Show-PluginBlocked {
    param([string]$RequestMode, $Info, [bool]$BringToFront = $false)
    $parts = @()
    if ($Info -and $Info.mode) { $parts += ('mode=' + [string]$Info.mode) }
    if ($Info -and $Info.hostPid -gt 0) { $parts += ('hostPid=' + [string]$Info.hostPid) }
    if ($Info -and $Info.mcpPid -gt 0) { $parts += ('mcpPid=' + [string]$Info.mcpPid) }
    $desc = ($parts -join ', ')
    Write-Log ('instance-guard-blocked request=' + $RequestMode + ' existing=' + $desc)
    Write-Host ('[plugin-glm] already running (' + $desc + '); no new window opened. Request=' + $RequestMode)
    Write-Host 'Reuse existing; to replace: scripts\start.bat -visible -takeover (or scripts\start.bat -stop first).'
    if ($BringToFront -and $Info -and $Info.hwnd -gt 0 -and (Test-Path -LiteralPath $WindowPs)) {
        try { & powershell -NoProfile -ExecutionPolicy Bypass -File $WindowPs -Action show -Hwnd ([string]$Info.hwnd) | Out-Null } catch { }
    }
}

function Test-PluginBlockedRequest {
    param([string]$RequestMode)
    if ($Takeover) { return $false }
    $info = Get-PluginGuardInfo
    $decision = Get-PluginInstanceDecision -StateInfo $info -RequestMode $RequestMode
    if (-not $decision.allow) {
        Show-PluginBlocked $RequestMode $info ($RequestMode -in @('visible', 'menu'))
        return $true
    }
    return $false
}

function Test-PluginActiveTasksWarning {
    try {
        $tasksPath = Join-Path $LogDir 'tasks.json'
        if (-not (Test-Path -LiteralPath $tasksPath)) { return }
        $raw = Get-Content -LiteralPath $tasksPath -Raw -Encoding UTF8
        if (-not $raw) { return }
        $obj = $raw | ConvertFrom-Json
        if (-not $obj -or -not $obj.tasks) { return }
        $active = 0
        foreach ($prop in $obj.tasks.PSObject.Properties) {
            $t = $prop.Value
            if ($t -and ($t.status -in @('running', 'sending', 'sent', 'generating', 'monitor', 'wait-reply'))) { $active++ }
        }
        if ($active -gt 0) {
            Write-Log ('instance-guard-takeover-inflight tasks=' + $active)
            Write-Host ('[plugin-glm] WARN: ' + $active + ' in-flight task(s) will be interrupted by manual takeover.') -ForegroundColor Yellow
        }
    } catch { }
}

function Stop-McpForTakeover {
    $h = Get-McpHealth
    $info = Get-PluginInstanceStateInfo -Root $Root -StateFile $StateFile -Health $h
    if (-not $h -and -not $info.hostAlive) { return $true }
    Write-Log ('instance-guard-takeover-stop hostPid=' + [string]$info.hostPid + ' ownerPid=' + [string]$info.ownerPid + ' mcpPid=' + [string]$info.mcpPid)
    if ($info.hostPid -gt 0 -and $info.hostAlive -and $info.hostPid -ne $PID) {
        try { Stop-Process -Id ([int]$info.hostPid) -Force -ErrorAction Stop } catch { }
    }
    if ($info.ownerPid -gt 0 -and $info.ownerPid -ne $PID -and $info.ownerPid -ne $info.hostPid -and (Test-PluginRootProcess -ProcessId ([int]$info.ownerPid) -Root $Root)) {
        try { Stop-Process -Id ([int]$info.ownerPid) -Force -ErrorAction Stop } catch { }
    }
    if ($h -and $h.pid -and ([int]$h.pid -ne $PID)) {
        try { Stop-Process -Id ([int]$h.pid) -Force -ErrorAction Stop } catch { }
    }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $h2 = Get-McpHealth
        $info2 = Get-PluginInstanceStateInfo -Root $Root -StateFile $StateFile -Health $h2
        if (-not $h2 -and -not $info2.hostAlive) {
            Write-Log 'instance-guard-takeover-complete'
            return $true
        }
        Start-Sleep -Milliseconds 300
    }
    Write-Log ('instance-guard-takeover-timeout hostAlive=' + [string]$info.hostAlive + ' mcpPid=' + [string]$info.mcpPid)
    return $false
}

function Enter-PluginInstance {
    param([string]$RequestMode)
    $info = Get-PluginGuardInfo
    $takeBg = $false
    $doTakeover = [bool]$Takeover
    $existing = $false
    if ($info) {
        if ($info.hostAlive -or ([int]$info.mcpPid -gt 0) -or $info.serviceRunning) { $existing = $true }
    }
    if (-not $doTakeover -and $existing) {
        $choice = Read-TakeoverPrompt $RequestMode $info
        if ($choice -eq 'takeover') {
            $doTakeover = $true
        } else {
            $pidTxt = if ($info.mcpPid -and [int]$info.mcpPid -gt 0) { [string]$info.mcpPid } elseif ($info.hostPid -and [int]$info.hostPid -gt 0) { [string]$info.hostPid } else { '?' }
            Write-Host ('[保留] 已有 plugin-glm 实例继续运行（PID ' + $pidTxt + '）；本次不接管')
            return $false
        }
    }
    if ($doTakeover) {
        Write-Log ('instance-guard-takeover request=' + $RequestMode)
        Test-PluginActiveTasksWarning
        $ok = Stop-McpForTakeover
        if (-not $ok) {
            Write-Host '[ERROR] 接管失败：旧实例未能在限定时间内停止（未强杀非本插件进程；日志：output\start.log）' -ForegroundColor Red
            $script:GuardFatal = $true
            return $false
        }
        $info = Get-PluginGuardInfo
    } else {
        $decision = Get-PluginInstanceDecision -StateInfo $info -RequestMode $RequestMode
        if (-not $decision.allow) {
            Write-Host '[保留] 已有 plugin-glm 实例继续运行；本次不接管'
            return $false
        }
        $takeBg = [bool]$decision.takeoverBackground
        if ($takeBg) {
            Write-Log ('instance-guard-takeover-background request=' + $RequestMode + ' oldMode=' + [string]$info.mode + ' oldMcpPid=' + [string]$info.mcpPid + ' oldOwnerPid=' + [string]$info.ownerPid)
        }
    }
    $mutex = New-Object System.Threading.Mutex($false, (Get-PluginInstanceMutexName $Root))
    $got = $false
    try { $got = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] {
        $got = $true
        Write-Log 'instance-guard-abandoned'
    } catch {
        $got = $false
    }
    if (-not $got) {
        Write-Log ('instance-guard-blocked request=' + $RequestMode + ' reason=mutex-busy')
        Write-Host ('[plugin-glm] already starting/running (mutex busy); no new window opened. Request=' + $RequestMode)
        try { $mutex.Dispose() } catch { }
        return $false
    }
    $script:InstanceMutex = $mutex
    if ($takeBg) {
        Test-PluginActiveTasksWarning
        $oldMcp = 0
        if ($info -and $info.mcpPid) { $oldMcp = [int]$info.mcpPid }
        $ok = Stop-McpForTakeover
        if (-not $ok) {
            Write-Host '[plugin-glm] ERROR: takeover timed out; background MCP is still running.' -ForegroundColor Red
            $script:GuardFatal = $true
            return $false
        }
        $after = Get-PluginGuardInfo
        if ($after.serviceRunning) {
            Write-Host '[plugin-glm] ERROR: background MCP still running after takeover stop.' -ForegroundColor Red
            $script:GuardFatal = $true
            return $false
        }
        Write-Log ('instance-guard-takeover-background-acquired oldMcpPid=' + [string]$oldMcp + ' newHostPid=' + [string]$PID)
    }
    return $true
}

function Read-TakeoverPrompt([string]$ReqMode, $Info) {
    $interactive = $false
    try { $interactive = -not [Console]::IsInputRedirected } catch { $interactive = $false }
    if (-not $interactive -or $NoPrompt) { return 'keep' }
    $pidTxt = '?'
    if ($Info -and $Info.mcpPid -and [int]$Info.mcpPid -gt 0) { $pidTxt = [string]$Info.mcpPid }
    elseif ($Info -and $Info.hostPid -and [int]$Info.hostPid -gt 0) { $pidTxt = [string]$Info.hostPid }
    Write-Host ('检测到运行中的 plugin-glm：PID ' + $pidTxt + '；请求模式=' + $ReqMode)
    Write-Host '  [1] 接管（停止旧实例并按当前模式启动）'
    Write-Host '  [0] 保留现有实例（不停止、不改配置、不占端口）'
    Write-Host '10 秒内按 1 接管；按 0 / 无输入 / 超时默认保留'
    try {
        & choice.exe /c 10 /n /t 10 /d 0 /m '选择 [1=接管 / 0=保留]（10秒默认保留）: ' | Out-Null
        if ($LASTEXITCODE -eq 1) { return 'takeover' }
    } catch { }
    return 'keep'
}
if ($GuardCheck) {
    $interactive = $false
    try { $interactive = -not [Console]::IsInputRedirected } catch { $interactive = $false }
    if ($interactive -and -not $NoPrompt) {
        # 交互终端交给主流程显示 10 秒接管选择（[1] 接管 / [0] 保留）；非交互/-NoPrompt 保持原判定（默认保留）
        exit 0
    }
    if (Test-PluginBlockedRequest $RequestMode) { exit 10 }
    exit 0
}
if ($PromptTakeover) {
    # 供 start.bat 的 hidden 分支在可见控制台先完成 10 秒接管选择；exit 20=继续启动、0=保留、7=接管失败
    $info = Get-PluginGuardInfo
    $existing = $false
    if ($info -and ($info.hostAlive -or ([int]$info.mcpPid -gt 0) -or $info.serviceRunning)) { $existing = $true }
    if (-not $existing) { exit 20 }
    $choice = Read-TakeoverPrompt $RequestMode $info
    if ($choice -ne 'takeover') {
        $pidTxt = if ($info.mcpPid -and [int]$info.mcpPid -gt 0) { [string]$info.mcpPid } elseif ($info.hostPid -and [int]$info.hostPid -gt 0) { [string]$info.hostPid } else { '?' }
        Write-Host ('[保留] 已有 plugin-glm 实例继续运行（PID ' + $pidTxt + '）；本次不接管')
        Write-Log ('instance-guard-keep request=' + $RequestMode)
        exit 0
    }
    Write-Log ('instance-guard-takeover request=' + $RequestMode)
    Test-PluginActiveTasksWarning
    $ok = Stop-McpForTakeover
    if (-not $ok) {
        Write-Host '[ERROR] 接管失败：旧实例未能在限定时间内停止（未强杀非本插件进程；日志：output\start.log）' -ForegroundColor Red
        exit 7
    }
    Write-Host '[接管] 已停止旧实例，按当前模式启动'
    exit 20
}

function Resolve-ProfileInfo([bool]$Ensure) {
    $profileArgs = @()
    if ($Ensure) { $profileArgs = @('--ensure', '--json') } else { $profileArgs = @('--status') }
    if ($ProfileOverride) { $profileArgs += @('--cli', $ProfileOverride) }
    $raw = & $Node $ProfileCli @profileArgs
    if ($LASTEXITCODE -ne 0) { throw 'profile 解析失败，请检查 output/profile.json' }
    return ($raw | ConvertFrom-Json)
}

function Get-NextProfileSuggestion {
    $base = Get-DefaultChromeProfileDir
    $i = 2
    while (Test-Path -LiteralPath ($base + '-' + $i)) { $i++ }
    return $base + '-' + $i
}

function Invoke-ProfileMenu {
    $cur = Resolve-ProfileInfo $false
    Write-Host ('当前 profile: ' + $cur.profileDir + '  (source=' + $cur.source + ')')
    Write-Host ('  [1] 使用默认 profile (' + (Get-DefaultChromeProfileDir) + ')')
    Write-Host '  [2] 新建或指定 profile'
    Write-Host '  [3] 恢复默认'
    Write-Host '  [0] 取消'
    $sel = Read-Host '请选择'
    switch ($sel) {
        '1' {
            $out = & $Node $ProfileCli '--default'
            if ($LASTEXITCODE -ne 0) { throw '设置默认 profile 失败' }
            Write-Host ('已设置: ' + (($out | ConvertFrom-Json).profileDir))
        }
        '2' {
            $suggest = Get-NextProfileSuggestion
            $answer = Read-Host ('路径 [' + $suggest + ']')
            $target = if ([string]::IsNullOrWhiteSpace($answer)) { $suggest } else { $answer.Trim() }
            if (-not [System.IO.Path]::IsPathRooted($target)) {
                $target = Join-Path (Get-Location).Path $target
            }
            $out = & $Node $ProfileCli '--set' $target
            if ($LASTEXITCODE -ne 0) { throw '设置 profile 失败' }
            $saved = $out | ConvertFrom-Json
            Write-Host ('已保存: ' + $saved.profileDir)
            Write-Host '提示：新 profile 未登录，请运行 start.bat -visible 登录。'
        }
        '3' {
            $out = & $Node $ProfileCli '--reset'
            if ($LASTEXITCODE -ne 0) { throw '恢复默认失败' }
            Write-Host ('已恢复默认: ' + (($out | ConvertFrom-Json).profileDir))
        }
        default { Write-Host '已取消' }
    }
}

if ($ProfileStatus) {
    & $Node $ProfileCli '--status'
    exit $LASTEXITCODE
}
if ($ProfileSet) {
    if (Test-PluginBlockedRequest 'profile') { exit 0 }
    $target = $ProfileSet
    if (-not [System.IO.Path]::IsPathRooted($target)) { $target = Join-Path (Get-Location).Path $target }
    & $Node $ProfileCli '--set' $target
    exit $LASTEXITCODE
}
if ($ProfileDefault) {
    if (Test-PluginBlockedRequest 'profile') { exit 0 }
    & $Node $ProfileCli '--default'
    exit $LASTEXITCODE
}
if ($ProfileMenu) {
    if (Test-PluginBlockedRequest 'profile') { exit 0 }
    Invoke-ProfileMenu
    exit 0
}

$cfgPath = Join-Path $Root 'config.json'
if (-not (Test-Path -LiteralPath $cfgPath)) {
    $example = Join-Path $Root 'config.example.json'
    if (Test-Path -LiteralPath $example) {
        Copy-Item -LiteralPath $example -Destination $cfgPath -Force
        Write-Host '[WARN] config.json missing; created from config.example.json with defaults. Replacing the folder does not carry config.json. Restore your backup or rerun install.bat to keep custom settings.' -ForegroundColor Yellow
    }
}
$Cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$profileInfo = Resolve-ProfileInfo $true
$profileDir = [string]$profileInfo.profileDir
$profileSource = [string]$profileInfo.source
$profileResolvedFrom = [string]$profileInfo.resolvedFrom
$profileFile = [string]$profileInfo.profileFile
$LogDir = Join-Path $Root 'output'
New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
$LogFile = Join-Path $LogDir 'start.log'
$StateFile = Join-Path $LogDir 'launcher-state.json'
$WindowPs = Join-Path $Here 'lib\window.ps1'
$ChromePs = Join-Path $Here 'lib\chrome.ps1'

function Test-Page {
    & $Node (Join-Path $Here 'cdp-probe.mjs') 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
}

function Read-State {
    try {
        if (Test-Path -LiteralPath $StateFile) {
            return (Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json)
        }
    } catch { }
    return $null
}

function Write-State([string]$StateMode, [int]$ChromePid, [long]$Hwnd = 0) {
    $prev = Read-State
    $mcpHostPid = 0
    $mcpHostStartedAt = ''
    $mcpPid = 0
    $mcpMode = ''
    $ownerPid = 0
    if ($prev) {
        if ($prev.mcpHostPid) { $mcpHostPid = [int]$prev.mcpHostPid }
        if ($prev.mcpHostStartedAt) { $mcpHostStartedAt = [string]$prev.mcpHostStartedAt }
        if ($prev.mcpPid) { $mcpPid = [int]$prev.mcpPid }
        if ($prev.mcpMode) { $mcpMode = [string]$prev.mcpMode }
        if ($prev.ownerPid) { $ownerPid = [int]$prev.ownerPid }
    }
    $obj = [pscustomobject]@{
        mode             = $StateMode
        port             = [int]$Cfg.cdpPort
        chromePid        = $ChromePid
        hwnd             = $Hwnd
        profile          = $profileDir
        updatedAt        = (Get-Date).ToString('o')
        mcpHostPid       = $mcpHostPid
        mcpHostStartedAt = $mcpHostStartedAt
        mcpPid           = $mcpPid
        mcpMode          = $mcpMode
        ownerPid         = $ownerPid
    }
    $obj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8
}

function Set-McpState([int]$McpHostPid, [string]$McpHostStartedAt, [int]$McpPid, [string]$McpMode, [int]$OwnerPid) {
    $prev = Read-State
    $stateMode = $Mode
    $chromePid = 0
    $hwnd = 0
    if ($prev) {
        if ($prev.mode -and [string]$prev.mode -ne 'stopped') { $stateMode = [string]$prev.mode }
        if ($prev.chromePid) { $chromePid = [int]$prev.chromePid }
        if ($prev.hwnd) { $hwnd = [long]$prev.hwnd }
    }
    if ($McpHostPid -eq 0 -and $McpMode -eq 'detached') { $stateMode = 'detached' }
    $obj = [pscustomobject]@{
        mode             = $stateMode
        port             = [int]$Cfg.cdpPort
        chromePid        = $chromePid
        hwnd             = $hwnd
        profile          = $profileDir
        updatedAt        = (Get-Date).ToString('o')
        mcpHostPid       = $McpHostPid
        mcpHostStartedAt = $McpHostStartedAt
        mcpPid           = $McpPid
        mcpMode          = $McpMode
        ownerPid         = $OwnerPid
    }
    $obj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8
}

function Start-McpServerProcess([int]$OwnerPid, [string]$OwnerStartedAt) {
    $serverScript = Join-Path $Here 'glm-mcp-server.mjs'
    $serverArgs = @('"' + $serverScript + '"')
    if ($OwnerPid -gt 0) {
        $serverArgs += @('--owner-pid', [string]$OwnerPid)
        if ($OwnerStartedAt) { $serverArgs += @('--owner-started-at', $OwnerStartedAt) }
    }
    return Start-Process -FilePath $Node -ArgumentList $serverArgs -WindowStyle Hidden -PassThru
}

function Wait-McpHealth([int]$TimeoutSec = 20, $Proc = $null) {
    $end = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $end) {
        if ($Proc) {
            try { if ($Proc.HasExited) { return $null } } catch { }
        }
        $h = Get-McpHealth
        if ($h) { return $h }
        Start-Sleep -Milliseconds 400
    }
    return $null
}

function Start-McpBound {
    $script:StartErrorCode = 0
    $existing = Get-McpHealth
    if ($existing) {
        Write-Log ('MCP already running pid=' + $existing.pid + ' mode=' + $existing.mode + ' ownerPid=' + $existing.ownerPid + '; reuse')
        return [pscustomobject]@{ health = $existing; owned = $false; hostPid = 0 }
    }
    $probe = Get-McpPortProbe
    if ($probe -and $probe.foreignHealth) {
        Write-Log ('MCP port conflict: foreign service on port ' + [int]$Cfg.mcpPort + ' plugin=' + [string]$probe.foreignHealth.plugin)
        $script:StartErrorCode = 43
        return $null
    }
    $startedAt = (Get-Date).ToString('o')
    $proc = Start-McpServerProcess $PID $startedAt
    Write-Log ('MCP process spawn pid=' + $proc.Id + '; waiting health')
    $h = Wait-McpHealth 25 $proc
    if (-not $h) {
        try { if ($proc.HasExited -and [int]$proc.ExitCode -eq 43) { $script:StartErrorCode = 43 } } catch { }
        Write-Log 'MCP bound start failed'
        return $null
    }
    Set-McpState $PID $startedAt ([int]$h.pid) 'bound' ([int]$PID)
    return [pscustomobject]@{ health = $h; owned = $true; hostPid = $PID }
}

function Start-McpDetached {
    $script:StartErrorCode = 0
    $existing = Get-McpHealth
    if ($existing) {
        Write-Log ('MCP already running pid=' + $existing.pid + ' mode=' + $existing.mode + '; reuse')
        return $existing
    }
    $probe = Get-McpPortProbe
    if ($probe -and $probe.foreignHealth) {
        Write-Log ('MCP port conflict: foreign service on port ' + [int]$Cfg.mcpPort + ' plugin=' + [string]$probe.foreignHealth.plugin)
        $script:StartErrorCode = 43
        return $null
    }
    $proc = Start-McpServerProcess 0 ''
    Write-Log ('MCP detached spawn pid=' + $proc.Id + '; waiting health')
    $waitSec = 25
    $managedRun = Get-ProcessEnvVar 'AGENT_MEMORY_LIFECYCLE'
    $managedRun2 = Get-ProcessEnvVar 'AGENT_MEMORY_MANAGED_RUN'
    $managedInst = Get-ProcessEnvVar 'AGENT_MEMORY_MANAGED_INSTALL'
    if ($managedRun -eq '1' -or $managedRun2 -eq '1' -or $managedInst -eq '1') { $waitSec = 15 }
    $h = Wait-McpHealth $waitSec $proc
    if (-not $h) {
        try { if ($proc.HasExited -and [int]$proc.ExitCode -eq 43) { $script:StartErrorCode = 43 } } catch { }
        return $null
    }
    if ($h) {
        Set-McpState 0 '' ([int]$h.pid) 'detached' 0
    }
    return $h
}

function Stop-McpForTakeoverLegacyUnused {
    $h = Get-McpHealth
    if (-not $h) { return }
    Write-Log ('takeover: stopping MCP pid=' + $h.pid + ' mode=' + $h.mode + ' ownerPid=' + $h.ownerPid)
    $ownerPid = 0
    if ($h.ownerPid) { $ownerPid = [int]$h.ownerPid }
    if ($ownerPid -gt 0 -and $ownerPid -ne $PID) {
        $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ownerPid) -ErrorAction SilentlyContinue
        if ($proc -and $proc.CommandLine -and ([string]$proc.CommandLine -like '*start.ps1*')) {
            try { Stop-Process -Id $ownerPid -Force -ErrorAction Stop } catch { }
        }
    }
    try { Stop-Process -Id ([int]$h.pid) -Force -ErrorAction Stop } catch { }
    for ($i = 0; $i -lt 15; $i++) {
        Start-Sleep -Milliseconds 400
        if (-not (Get-McpHealth)) { break }
    }
    if ($ownerPid -gt 0 -and $ownerPid -ne $PID) {
        for ($i = 0; $i -lt 20; $i++) {
            $alive = $false
            try { Get-Process -Id $ownerPid -ErrorAction Stop | Out-Null; $alive = $true } catch { }
            if (-not $alive) { break }
            Start-Sleep -Milliseconds 300
            if ($i -eq 19) {
                try { Stop-Process -Id $ownerPid -Force -ErrorAction Stop } catch { }
            }
        }
    }
}

function Clear-McpStateIfMine {
    $prev = Read-State
    if (-not $prev) { return }
    $hostPid = 0
    if ($prev.mcpHostPid) { $hostPid = [int]$prev.mcpHostPid }
    if ($hostPid -ne $PID) { return }
    $stateMode = 'stopped'
    if ($prev.mode) { $stateMode = [string]$prev.mode }
    $chromePid = 0
    if ($prev.chromePid) { $chromePid = [int]$prev.chromePid }
    $hwnd = 0
    if ($prev.hwnd) { $hwnd = [long]$prev.hwnd }
    $obj = [pscustomobject]@{
        mode             = $stateMode
        port             = [int]$Cfg.cdpPort
        chromePid        = $chromePid
        hwnd             = $hwnd
        profile          = $profileDir
        updatedAt        = (Get-Date).ToString('o')
        mcpHostPid       = 0
        mcpHostStartedAt = ''
        mcpPid           = 0
        mcpMode          = ''
        ownerPid         = 0
    }
    $obj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8
}

function Get-ChromeStatus {
    try {
        $statusArgs = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', $ChromePs,
            '-Action', 'status',
            '-Port', [string]$Cfg.cdpPort,
            '-ProfileDir', $profileDir
        )
        if ($Cfg.chromePath) { $statusArgs += @('-ChromePath', [string]$Cfg.chromePath) }
        return (& powershell @statusArgs) | ConvertFrom-Json
    } catch { return $null }
}

function Get-CdpChromeInfo {
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
            if (-not $_.CommandLine) { return $false }
            return ([string]$_.CommandLine).Contains('--remote-debugging-port=' + [string]$Cfg.cdpPort)
        })
        if ($procs.Count -eq 0) { return $null }
        $main = @($procs | Where-Object { $_.CommandLine -notlike '*--type=*' })
        $p = if ($main.Count -gt 0) { $main[0] } else { $procs[0] }
        $m = [regex]::Match([string]$p.CommandLine, '--user-data-dir=(?:"([^"]+)"|(\S+))')
        $profile = ''
        if ($m.Success -and $m.Groups[1].Success) { $profile = $m.Groups[1].Value }
        elseif ($m.Success) { $profile = $m.Groups[2].Value }
        return [pscustomobject]@{ pid = [int]$p.ProcessId; profileDir = $profile }
    } catch { return $null }
}

# Account safety: only allow the interactive desktop session (no SSH/service session).
$mySession = 0
try { $mySession = (Get-Process -Id $PID).SessionId } catch { }
$desktopSession = 0
try {
    $exp = Get-Process -Name explorer -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($exp) { $desktopSession = $exp.SessionId }
} catch { }
if ($desktopSession -gt 0 -and $mySession -gt 0 -and $mySession -ne $desktopSession) {
    Write-Log ('refuse: non-desktop session my=' + $mySession + ' desktop=' + $desktopSession)
    if ($Mode -eq 'visible') {
        Write-Host 'Refuse: start this from the desktop session, not SSH/service session.' -ForegroundColor Red
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 4
}

if ($Ps) {
    & $Node (Join-Path $Here 'server-ps.mjs')
    exit $LASTEXITCODE
}
if ($Version) {
    $pkg = Get-Content -LiteralPath (Join-Path $Root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $stateInfo = Read-State
    $mcpHealth = Get-McpHealth
    $mcpState = [pscustomobject]@{ running = $false; pid = 0; mode = ''; ownerPid = 0; bound = $false }
    if ($mcpHealth) {
        $mcpState = [pscustomobject]@{
            running  = $true
            pid      = [int]$mcpHealth.pid
            mode     = [string]$mcpHealth.mode
            ownerPid = [int]$mcpHealth.ownerPid
            bound    = [bool]$mcpHealth.bound
        }
    }
    [pscustomobject]@{
        version           = [string]$pkg.version
        cdpPort           = [int]$Cfg.cdpPort
        mcpPort           = [int]$Cfg.mcpPort
        mcpUrl            = ('http://127.0.0.1:' + [int]$Cfg.mcpPort + '/mcp')
        mcp               = $mcpState
        profile           = $profileDir
        profileSource     = $profileSource
        profileResolvedFrom = $profileResolvedFrom
        profileFile       = $profileFile
        launcherState     = $stateInfo
    } | ConvertTo-Json -Depth 6
    exit 0
}
if ($Heal) {
    & $Node (Join-Path $Here 'heal-cli.mjs')
    exit $LASTEXITCODE
}
if ($StatusLine) {
    $h = Get-McpHealth
    $hostPid = 0
    $st = Read-State
    if ($st -and $st.mcpHostPid) { $hostPid = [int]$st.mcpHostPid }
    if ($h) {
        Write-Host ('MCP: running pid=' + $h.pid + ' mode=' + $h.mode + ' owner=' + $h.ownerPid + ' host=' + $hostPid)
        if ([int]$h.ownerPid -eq 0) {
            Write-Host '[i] background MCP running; Start visible/hidden takes it over.' -ForegroundColor Yellow
        }
    } else {
        Write-Host 'MCP: stopped'
    }
    Write-Host ('Profile: ' + $profileDir + ' (source=' + $profileSource + ')')
    exit 0
}
if ($McpBg) {
    if (-not (Enter-PluginInstance 'mcp-bg')) {
        if ($script:GuardFatal) { exit 7 }
        exit 0
    }
    $h = Start-McpDetached
    if (-not $h) {
        Write-Host '[ERROR] 启动失败：后台 MCP 未通过健康检查（日志：output\start.log）' -ForegroundColor Red
        if ($script:StartErrorCode -eq 43) { exit 43 }
        exit 1
    }
    Write-Host ('MCP started in background pid=' + $h.pid + ' mode=' + $h.mode)
    exit 0
}
if ($Mcp) {
    if ($ClientEntry) {
        if ($Takeover) {
            Write-Log 'instance-guard-takeover request=mcp-client'
            $ok = Stop-McpForTakeover
            if (-not $ok) {
                Write-Host '[ERROR] 接管失败：旧实例未能在限定时间内停止（日志：output\start.log）' -ForegroundColor Red
                exit 7
            }
        }
    } elseif (-not (Enter-PluginInstance 'mcp')) {
        if ($script:GuardFatal) { exit 7 }
        exit 0
    }
    $mcpInfo = Start-McpBound
    if (-not $mcpInfo) {
        Write-Host '[ERROR] 启动失败：MCP 服务未通过健康检查（日志：output\start.log）' -ForegroundColor Red
        if ($script:StartErrorCode -eq 43) { exit 43 }
        exit 1
    }
    if (-not $mcpInfo.owned) {
        Write-Host ('MCP already running pid=' + $mcpInfo.health.pid + ' mode=' + $mcpInfo.health.mode + '; this window will not own it.')
        Write-Host 'Use start.bat -mcp -takeover to take it over.'
        exit 0
    }
    Write-Host ('MCP bound to this window pid=' + $mcpInfo.health.pid + '; close this window to stop it.')
    while ($true) {
        Start-Sleep -Seconds 2
        $h = Get-McpHealth
        if (-not $h) { break }
    }
    Clear-McpStateIfMine
    exit 0
}

if ($ClientEntry) {
    if ($Takeover) {
        $ok = Stop-McpForTakeover
        if (-not $ok) {
            Write-Host '[ERROR] 接管失败：旧实例未能在限定时间内停止（日志：output\start.log）' -ForegroundColor Red
            exit 7
        }
    }
} elseif (-not (Enter-PluginInstance $Mode)) {
    if ($script:GuardFatal) { exit 7 }
    exit 0
}

Write-Log 'plugin-glm start begin'

# 0.8.9：所有启动/复用统一走 chrome-guard（单实例、跨进程锁、僵死清理）。
$env:GLM_PROFILE_DIR = $profileDir
$guard = $null
try {
    $guardRaw = & $Node (Join-Path $Here 'chrome-guard.mjs') 'ensure' 2>$null
    if ($guardRaw) { $guard = (($guardRaw | Out-String) | ConvertFrom-Json) }
} catch { }
if ($guard -and $guard.action -eq 'refused') {
    Write-Log ('guard refused: ' + $guard.reason)
    if ($Mode -eq 'visible') {
        Write-Host ('Chrome guard refused: ' + $guard.reason) -ForegroundColor Red
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 3
}

$state = Read-State
$chromeState = Get-ChromeStatus
$mainPid = 0
$instancePort = 0
if ($chromeState -and $chromeState.instances -and @($chromeState.instances).Count -gt 0) {
    $instancePort = [int]@($chromeState.instances)[0].port
    $mainPid = [int]@($chromeState.instances)[0].pid
}
$pageReady = Test-Page
if ($guard -and ($guard.action -eq 'started' -or $guard.action -eq 'reuse')) {
    $mainPid = [int]$guard.pid
    $instancePort = [int]$Cfg.cdpPort
    $pageReady = $true
    Write-Log ('guard: ' + $guard.action + ' pid=' + $mainPid)
}

$listenerPid = 0
try {
    $conns = @(Get-NetTCPConnection -LocalPort ([int]$Cfg.cdpPort) -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalAddress -in @('127.0.0.1', '0.0.0.0', '::', '::1') })
    $conn = $conns | Select-Object -First 1
    if ($conn) { $listenerPid = [int]$conn.OwningProcess }
} catch { }

if ($listenerPid -gt 0 -and $mainPid -eq 0) {
    Write-Log ('refuse: port ' + $Cfg.cdpPort + ' is used by another process pid=' + $listenerPid)
    if ($Mode -eq 'visible') {
        Write-Host ('Port ' + $Cfg.cdpPort + ' is used by another process (pid=' + $listenerPid + '); change cdpPort or close it.') -ForegroundColor Red
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 3
}

# If CDP is alive but the configured profile has no instance, adopt the
# existing Chrome that owns port 9024 instead of refusing.
if ($pageReady -and $mainPid -eq 0) {
    $cdpInfo = Get-CdpChromeInfo
    if ($cdpInfo -and $cdpInfo.profileDir) {
        $profileDir = [string]$cdpInfo.profileDir
        $mainPid = [int]$cdpInfo.pid
        $instancePort = [int]$Cfg.cdpPort
        Write-Log ('adopt existing Chrome pid=' + $mainPid + ' profile=' + $profileDir)
    }
}

if ($pageReady -and $mainPid -eq 0) {
    Write-Log ('refuse: port ' + $Cfg.cdpPort + ' is used by another Chrome/program')
    if ($Mode -eq 'visible') {
        Write-Host ('Port ' + $Cfg.cdpPort + ' is used by another Chrome/program; change cdpPort in config.json or close it.') -ForegroundColor Red
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 3
}

if ($mainPid -gt 0 -and $instancePort -ne [int]$Cfg.cdpPort) {
    Write-Log ('refuse: plugin profile is running on another port ' + $instancePort)
    if ($Mode -eq 'visible') {
        Write-Host ('Plugin Chrome is on port ' + $instancePort + '; run stop.bat then start.bat again.') -ForegroundColor Red
        Read-Host 'Press Enter to close' | Out-Null
    }
    exit 3
}

if ($mainPid -gt 0 -and $pageReady) {
    $hwnd = 0
    if ($state -and $state.hwnd) { $hwnd = [long]$state.hwnd }
    $winAction = if ($Mode -eq 'visible') { 'show' } else { 'hide' }
    $winArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $WindowPs, '-Action', $winAction, '-ProfileDir', $profileDir)
    if ($hwnd -gt 0) { $winArgs += @('-Hwnd', [string]$hwnd) }
    if ($mainPid -gt 0) { $winArgs += @('-TargetPid', [string]$mainPid) }
    $win = & powershell @winArgs
    $winText = (@($win) -join ';')
    Write-Log ('takeover: ' + $winText)
    $match = [regex]::Match($winText, '(\d+):(\d+)')
    if ($match.Success) { $hwnd = [long]$match.Groups[2].Value }
    Write-State $Mode $mainPid $hwnd
} else {
    $useExternal = $false
    if ($Launcher -eq 'external') {
        $useExternal = $true
    } elseif ($Launcher -eq 'auto') {
        $useExternal = ([string]$Cfg.chromeLauncher -eq 'external')
    }
    $ext = [string]$Cfg.openChromeScript
    if ($useExternal -and -not (Test-Path -LiteralPath $ext)) {
        Write-Log ('external launcher missing, fallback to builtin: ' + $ext)
        $useExternal = $false
    }

    if ($useExternal) {
        Write-Log 'launching external OpenChromeMcp2 -Mode 10'
        $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ext, '-Mode', '10')
        if ($Mode -eq 'hidden') {
            Start-Process powershell -ArgumentList $psArgs -WindowStyle Hidden
        } else {
            Start-Process powershell -ArgumentList $psArgs -WindowStyle Normal
        }
    } else {
        Write-Log 'launching builtin chrome launcher'
        $chromeArgs = @(
            '-NoProfile', '-ExecutionPolicy', 'Bypass',
            '-File', $ChromePs,
            '-Action', 'start',
            '-Port', [string]$Cfg.cdpPort
        )
        $chromeArgs += @('-ProfileDir', $profileDir)
        if ($Cfg.chromePath) { $chromeArgs += @('-ChromePath', [string]$Cfg.chromePath) }
        $result = & powershell @chromeArgs
        Write-Log ('builtin launcher: ' + (@($result) -join ';'))
        if (@($result) -match 'CONFLICT') {
            if ($Mode -eq 'visible') { Read-Host 'Press Enter to close' | Out-Null }
            exit 3
        }
        if (@($result) -match 'NO_CHROME') {
            if ($Mode -eq 'visible') { Read-Host 'Press Enter to close' | Out-Null }
            exit 1
        }
    }

    $ready = $false
    for ($i = 0; $i -lt $WaitSec; $i++) {
        Start-Sleep -Seconds 1
        if (Test-Page) { $ready = $true; break }
    }
    if (-not $ready) {
        Write-Log 'CDP not ready after wait; abort'
        if ($Mode -eq 'visible') { Read-Host 'Press Enter to close' | Out-Null }
        exit 1
    }

    $chromeState = Get-ChromeStatus
    if ($chromeState -and $chromeState.instances -and @($chromeState.instances).Count -gt 0) {
        $mainPid = [int]@($chromeState.instances)[0].pid
    }
    $hwnd = 0
    $winAction = if ($Mode -eq 'visible') { 'show' } else { 'hide' }
    $win = & powershell -NoProfile -ExecutionPolicy Bypass -File $WindowPs -Action $winAction -ProfileDir $profileDir
    $winText = (@($win) -join ';')
    Write-Log ('window: ' + $winText)
    $match = [regex]::Match($winText, '(\d+):(\d+)')
    if ($match.Success) { $hwnd = [long]$match.Groups[2].Value }
    Write-State $Mode $mainPid $hwnd
}

# 0.8.9: guard 单写 chrome-instances；不再用旧 chrome-instance.mjs 记账。

Write-Log 'CDP page ready'

$mcpInfo = $null
if (-not $NoMcp) {
    $mcpInfo = Start-McpBound
    if (-not $mcpInfo) {
        Write-Log 'MCP not started'
        if ($Mode -eq 'visible') {
            Write-Host 'WARN: MCP service did not start; see output\mcp-server.log' -ForegroundColor Yellow
        }
    }
}

if ($Mode -eq 'visible') {
    while ($true) {
        $statusText = (& $Node (Join-Path $Here 'smoke.mjs') --status | Out-String)
        Write-Host $statusText
        try {
            $st = $statusText | ConvertFrom-Json
            if ($st.loginState -eq 'out') {
                Write-Host ('NOT LOGGED IN: profile=' + $profileDir + '; sign in to chatglm.cn in the opened Chrome window, then retry.') -ForegroundColor Yellow
            } elseif ($st.loginState -eq 'unknown') {
                Write-Host ('LOGIN UNKNOWN: cannot confirm login state (profile=' + $profileDir + '); check the page or sign in, then press R.') -ForegroundColor Yellow
            }
        } catch { }
        if ($mcpInfo) {
            $mcpLine = 'MCP: pid=' + $mcpInfo.health.pid + ' mode=' + $mcpInfo.health.mode + ' owner=' + $mcpInfo.health.ownerPid
            if ($mcpInfo.owned) {
                $mcpLine += '  (closing this window stops MCP; Chrome stays)'
            } else {
                $mcpLine += '  (held elsewhere; closing this window does NOT stop MCP)'
            }
            Write-Host $mcpLine -ForegroundColor Cyan
            if (-not $mcpInfo.owned) {
                Write-Host 'To take over: start.bat -visible -takeover (or -mcp -takeover)' -ForegroundColor Cyan
            }
        } else {
            Write-Host 'MCP: not running' -ForegroundColor Yellow
        }
        Write-Host ''
        Write-Host 'Closing this window keeps Chrome running. To stop everything: start.bat -stop'
        $key = ''
        try { $key = Read-Host 'Enter=close, M=menu, R=refresh' } catch { }
        if ($key -match '^[Rr]') { continue }
        if ($mcpInfo -and $mcpInfo.owned) { Clear-McpStateIfMine }
        if ($key -match '^[Mm]') {
            if ($MenuMode) { exit 10 }
            exit 0
        }
        exit 0
    }
} else {
    if ($mcpInfo -and $mcpInfo.owned) {
        Write-Log ('hidden host pid=' + $PID + ' waiting MCP pid=' + $mcpInfo.health.pid)
        while ($true) {
            Start-Sleep -Seconds 2
            $h = Get-McpHealth
            if (-not $h) { break }
        }
        Clear-McpStateIfMine
        Write-Log 'hidden host exit: MCP stopped'
    } else {
        Write-Log 'hidden host exits: MCP already held elsewhere or not started'
    }
}
