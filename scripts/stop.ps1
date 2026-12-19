param([switch]$KeepChrome, [switch]$UseOpenChrome)

$ErrorActionPreference = 'Stop'
try { $PSNativeCommandUseErrorActionPreference = $false } catch { }
$Here = $PSScriptRoot
$Root = Split-Path -Parent $Here
. (Join-Path $Here 'lib\profile-default.ps1')
$Cfg = [pscustomobject]@{}
try { $Cfg = Get-Content -LiteralPath (Join-Path $Root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
catch { $Cfg = [pscustomobject]@{} }
$cdpPort = if ($Cfg.cdpPort) { [int]$Cfg.cdpPort } else { 9024 }
$profileDir = Resolve-ChromeProfileDir -Root $Root

# 0.10.0：每次 stop 覆盖导出非终态任务摘要（只读 tasks.json + 写该文件；仅状态/长度/哈希，不含正文；失败不阻断 stop）。
function Export-PendingTasksSummary {
    try {
        $outDir = Join-Path $Root 'output'
        if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
        $tf = Join-Path $outDir 'tasks.json'
        $pending = New-Object System.Collections.ArrayList
        if (Test-Path -LiteralPath $tf -PathType Leaf) {
            $raw = [System.IO.File]::ReadAllText($tf)
            if ($raw) { $raw = $raw.TrimStart([char]0xFEFF) }
            $data = $raw | ConvertFrom-Json
            if ($data -and $data.tasks) {
                foreach ($p in $data.tasks.PSObject.Properties) {
                    $t = $p.Value
                    if (-not $t) { continue }
                    $st = ([string]$t.status).ToLowerInvariant()
                    if (-not $st) { continue }
                    if (@('done', 'failed', 'timeout', 'canceled', 'abandoned') -contains $st) { continue }
                    $item = [ordered]@{
                        taskId = [string]$t.taskId
                        status = $st
                        phase = [string]$t.phase
                        errorCode = [string]$t.errorCode
                        agentId = [string]$t.agentId
                        kind = [string]$t.kind
                        attempt = [int]($t.attempt)
                        retryAttempts = [int]($t.retryAttempts)
                        priority = [int]($t.priority)
                        promptLen = ([string]$t.prompt).Length
                        instructionLen = ([string]$t.instruction).Length
                        resultLen = ([string]$t.result).Length
                        requestHash = [string]$t.requestHash
                        updatedAt = [string]$t.updatedAt
                    }
                    [void]$pending.Add($item)
                }
            }
        }
        $obj = [ordered]@{ schema = 1; plugin = 'plugin-glm'; exportedAt = (Get-Date).ToString('o'); count = $pending.Count; tasks = @($pending.ToArray()) }
        $target = Join-Path $outDir 'rollback-pending-tasks.json'
        $tmp = $target + '.' + $PID + '.tmp'
        $json = $obj | ConvertTo-Json -Depth 6
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $target -Force
        Write-Output ('rollback pending tasks exported: ' + $pending.Count)
    } catch { Write-Output ('rollback pending export skipped: ' + $_.Exception.Message) }
}

$StateFile = Join-Path (Join-Path (Split-Path -Parent $Here) 'output') 'launcher-state.json'
$prevState = $null
try {
    if (Test-Path -LiteralPath $StateFile) {
        $prevState = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    }
} catch { }

try {

$chromePidBefore = 0
if ($prevState -and $prevState.chromePid) { $chromePidBefore = [int]$prevState.chromePid }

$stoppedHost = 0
if ($prevState -and $prevState.mcpHostPid) {
    $hostPid = [int]$prevState.mcpHostPid
    if ($hostPid -gt 0 -and $hostPid -ne $PID) {
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $hostPid) -ErrorAction SilentlyContinue
        if ($proc -and $proc.CommandLine -and ([string]$proc.CommandLine -like '*start.ps1*')) {
            $timeOk = $true
            if ($prevState.mcpHostStartedAt) {
                try {
                    $expected = [datetime]::Parse([string]$prevState.mcpHostStartedAt)
                    $actual = [datetime]$proc.CreationDate
                    $timeOk = [math]::Abs(($actual - $expected).TotalSeconds) -lt 20
                } catch { $timeOk = $false }
            }
            if ($timeOk) {
                try { Stop-Process -Id $hostPid -Force -ErrorAction Stop; $stoppedHost = $hostPid } catch { }
            }
        }
    }
}
if ($stoppedHost -gt 0) { Write-Output ('stopped hidden host: ' + $stoppedHost) }

$scriptNames = @('glm-mcp-server.mjs', 'glm-mcp.mjs', 'smoke.mjs')
$rootNorm = ''
try { $rootNorm = ([System.IO.Path]::GetFullPath($Root) -replace '[\\/]+$', '') } catch { $rootNorm = $Root }
function Test-InRoot([string]$cl) {
    if (-not $cl -or -not $rootNorm) { return $false }
    if ($cl.IndexOf($rootNorm + '\', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    $alt = $rootNorm.Replace('\', '/')
    return ($cl.IndexOf($alt + '/', [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
}
$lockPid = 0
try {
    $lockPath = Join-Path (Join-Path $Root 'output') 'mcp-server.lock'
    if (Test-Path -LiteralPath $lockPath) {
        $lockObj = Get-Content -LiteralPath $lockPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($lockObj.pid) { $lockPid = [int]$lockObj.pid }
    }
} catch { $lockPid = 0 }
$ids = @()
if ($lockPid -gt 0) { $ids += $lockPid }
$ids += @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
        $cl = [string]$_.CommandLine
        if (-not $cl) { return $false }
        $hasName = @($scriptNames | Where-Object { $cl -like ('*' + $_ + '*') }).Count -gt 0
        if (-not $hasName) { return $false }
        if ($cl -like '*glm-mcp-server.mjs*') { return (Test-InRoot $cl) }
        if ($cl -like '*glm-mcp.mjs*' -or $cl -like '*smoke.mjs*') { return (Test-InRoot $cl) }
        return $false
    } | ForEach-Object { [int]$_.ProcessId })
$targets = @($ids | Sort-Object -Unique | ForEach-Object {
    $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_) -ErrorAction SilentlyContinue
    if ($p -and $p.Name -eq 'node.exe') {
        $cl = [string]$p.CommandLine
        $isServer = $cl -like '*glm-mcp-server.mjs*'
        $needRoot = ($cl -like '*glm-mcp.mjs*') -or ($cl -like '*smoke.mjs*')
        if (($isServer -and (Test-InRoot $cl)) -or ($needRoot -and (Test-InRoot $cl))) { $p }
    }
})
foreach ($p in $targets) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop } catch { }
}
Write-Output ('stopped mcp/smoke processes: ' + $targets.Count)
$remaining = @()
$stopDeadline = (Get-Date).AddSeconds(3)
do {
    $remaining = @($targets | Where-Object {
        $procNow = Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue
        $null -ne $procNow
    })
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
} while ((Get-Date) -lt $stopDeadline)
$hostStillAlive = $false
if ($stoppedHost -gt 0) {
    $hostDeadline = (Get-Date).AddSeconds(3)
    do {
        $hostStillAlive = $null -ne (Get-Process -Id $stoppedHost -ErrorAction SilentlyContinue)
        if (-not $hostStillAlive) { break }
        Start-Sleep -Milliseconds 100
    } while ((Get-Date) -lt $hostDeadline)
}

# 0.8.6: with -KeepChrome, close managed plugin tabs only (never user tabs).
if ($KeepChrome) {
    try {
        $nodeForTabs = (Get-Command node -ErrorAction SilentlyContinue).Source
        if ($nodeForTabs) {
            $reclaimArgs = @((Join-Path $Here 'reclaim-tabs.mjs'), '--all', '--yes')
            $reclaimOut = & $nodeForTabs @reclaimArgs 2>&1
            Write-Output ('tabs reclaim: ' + (@($reclaimOut) -join ' '))
        }
    } catch { Write-Output 'tabs reclaim: skipped' }
}

try {
    $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
    if ($nodeExe) { & $nodeExe (Join-Path $Here 'heal-cli.mjs') --reset | Out-Null }
} catch { }

if ($remaining.Count -eq 0 -and -not $hostStillAlive) {
    try {
        $stateObj = [pscustomobject]@{
            mode             = 'stopped'
            port             = [int]$cdpPort
            chromePid        = 0
            hwnd             = 0
            profile          = $profileDir
            updatedAt        = (Get-Date).ToString('o')
            mcpHostPid       = 0
            mcpHostStartedAt = ''
            mcpPid           = 0
            mcpMode          = ''
            ownerPid         = 0
        }
        $stateObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $StateFile -Encoding UTF8
    } catch { }
} else {
    Write-Output ('launcher state preserved: still alive pids=' + (@($remaining | ForEach-Object { $_.ProcessId }) -join ',') + $(if ($hostStillAlive) { ' host=' + $stoppedHost } else { '' }))
}

if (-not $KeepChrome) {
    try {
        if ($UseOpenChrome) {
            $openScript = ''
            try { $openScript = [string]$Cfg.openChromeScript } catch { $openScript = '' }
            if ($openScript -and (Test-Path -LiteralPath $openScript -PathType Leaf)) {
                $extOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $openScript -Stop 2>&1
                $extCode = $LASTEXITCODE
                Write-Output ('chrome stop requested (external, exit ' + $extCode + '): ' + (@($extOut) -join ';'))
            } else {
                Write-Output 'chrome stop skipped: openChromeScript missing'
            }
        } else {
            $stopArgs = @(
                '-NoProfile', '-ExecutionPolicy', 'Bypass',
                '-File', (Join-Path $Here 'lib\chrome.ps1'),
                '-Action', 'stop',
                '-Port', [string]$cdpPort
            )
            $stopArgs += @('-ProfileDir', $profileDir)
            if ($Cfg.chromePath) { $stopArgs += @('-ChromePath', [string]$Cfg.chromePath) }
            $r = & powershell @stopArgs 2>&1
            $chromeStopCode = $LASTEXITCODE
            Write-Output ('chrome stop: ' + (@($r) -join ';') + ' (exit ' + $chromeStopCode + ')')
        }
    } catch { Write-Output ('chrome stop warning (suppressed): ' + $_.Exception.Message) }
}

# 0.8.8: record PID stop in the registry (keep generation history for restart/handover).
if (-not $KeepChrome -and $chromePidBefore -gt 0) {
    try {
        $chromeReg = Join-Path $Here 'chrome-instance.mjs'
        if (Test-Path $chromeReg) {
            $nodeForReg = (Get-Command node -ErrorAction SilentlyContinue).Source
            if ($nodeForReg) { & $nodeForReg $chromeReg stop --pid $chromePidBefore --reason 'stop' 2>$null | Out-Null }
        }
    } catch { }
}
} catch {
    try { Write-Output ('stop warning (suppressed): ' + $_.Exception.Message) } catch { }
} finally {
    Export-PendingTasksSummary
}
exit 0
