# plugin-glm 单实例启动闸门纯函数（运行时 helper）。
# 被 start.ps1 在加载配置/profile 之前 dot-source，保证 -GuardCheck 短路且快速。

function Get-PluginInstanceRootKey {
    param([string]$Root)
    $full = ''
    try { $full = [System.IO.Path]::GetFullPath($Root) } catch { $full = [string]$Root }
    return ($full.TrimEnd('\', '/').ToLowerInvariant())
}

function Get-PluginInstanceMutexName {
    param([string]$Root)
    $key = Get-PluginInstanceRootKey $Root
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($key)
        $hex = ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join ''
        return ('Local\plugin-glm-host-' + $hex.Substring(0, 16))
    } finally {
        $sha.Dispose()
    }
}

function Test-PluginRootProcess {
    param([int]$ProcessId, [string]$Root)
    if ($ProcessId -le 0) { return $false }
    $key = Get-PluginInstanceRootKey $Root
    try {
        $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $ProcessId) -ErrorAction Stop
        if (-not $proc -or -not $proc.Name -or -not $proc.CommandLine) { return $false }
        if ([string]$proc.Name -notmatch '^(powershell|pwsh)(\.exe)?$') { return $false }
        $cl = ([string]$proc.CommandLine).Replace('/', '\').ToLowerInvariant()
        return ($cl.Contains($key) -and $cl.Contains('start.ps1'))
    } catch {
        return $false
    }
}

function Get-PluginInstanceStateInfo {
    param([string]$Root, [string]$StateFile, $Health)
    $hostPid = 0
    $ownerPid = 0
    $mcpPid = 0
    $stateMode = ''
    $hwnd = 0
    if ($StateFile -and (Test-Path -LiteralPath $StateFile)) {
        try {
            $raw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
            if ($raw) {
                $st = $raw | ConvertFrom-Json
                if ($st) {
                    if ($st.mcpHostPid) { try { $hostPid = [int]$st.mcpHostPid } catch { } }
                    if ($st.ownerPid) { try { $ownerPid = [int]$st.ownerPid } catch { } }
                    if ($st.mcpPid) { try { $mcpPid = [int]$st.mcpPid } catch { } }
                    if ($st.mode) { $stateMode = [string]$st.mode }
                    if ($st.hwnd) { try { $hwnd = [long]$st.hwnd } catch { } }
                }
            }
        } catch { }
    }
    $hostAlive = Test-PluginRootProcess -ProcessId $hostPid -Root $Root
    $serviceRunning = $false
    if ($Health) {
        $serviceRunning = $true
        if ($Health.pid) { try { $mcpPid = [int]$Health.pid } catch { } }
        if ($Health.ownerPid) { try { $ownerPid = [int]$Health.ownerPid } catch { } }
        if ($Health.mode -and -not $stateMode) { $stateMode = [string]$Health.mode }
    }
    $ownerAlive = $false
    if ($ownerPid -gt 0) { $ownerAlive = Test-PluginRootProcess -ProcessId $ownerPid -Root $Root }
    if (-not $hostAlive -and $ownerAlive) {
        $hostAlive = $true
        $hostPid = $ownerPid
    }
    $active = ($hostAlive -or $serviceRunning)
    $mode = $stateMode
    if (-not $mode) {
        if ($hostAlive) { $mode = 'host' }
        elseif ($serviceRunning) { $mode = 'mcp' }
    }
    return [pscustomobject]@{
        active         = $active
        hostAlive      = $hostAlive
        serviceRunning = $serviceRunning
        hostPid        = $hostPid
        mcpPid         = $mcpPid
        ownerPid       = $ownerPid
        mode           = $mode
        hwnd           = $hwnd
    }
}

function Get-PluginInstanceDecision {
    param($StateInfo, [string]$RequestMode)
    $req = ([string]$RequestMode).ToLowerInvariant()
    $exempt = @('stop', 'status', 'version', 'ps', 'heal', 'help', 'profile-status')
    if ($exempt -contains $req) {
        return [pscustomobject]@{ allow = $true; reason = 'exempt'; takeoverBackground = $false }
    }
    if (-not $StateInfo -or -not $StateInfo.active) {
        return [pscustomobject]@{ allow = $true; reason = 'no-active'; takeoverBackground = $false }
    }
    if ($req -eq 'takeover') {
        return [pscustomobject]@{ allow = $true; reason = 'takeover'; takeoverBackground = $false }
    }
    if ($StateInfo.hostAlive) {
        return [pscustomobject]@{ allow = $false; reason = 'host-alive'; takeoverBackground = $false }
    }
    if ($StateInfo.serviceRunning) {
        if (@('visible', 'hidden', 'mcp') -contains $req) {
            return [pscustomobject]@{ allow = $true; reason = 'takeover-background'; takeoverBackground = $true }
        }
        if ($req -eq 'menu') {
            # 无参数双击是主要人工入口：仅后台服务时也必须打开引导菜单；菜单本身不启动宿主，后续选项再接管。
            return [pscustomobject]@{ allow = $true; reason = 'menu-open'; takeoverBackground = $false }
        }
        return [pscustomobject]@{ allow = $false; reason = 'service-running'; takeoverBackground = $false }
    }
    return [pscustomobject]@{ allow = $true; reason = 'no-host'; takeoverBackground = $false }
}
