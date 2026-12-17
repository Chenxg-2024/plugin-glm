param(
    [ValidateSet('start', 'stop', 'status')][string]$Action = 'status',
    [int]$Port = 9024,
    [string]$ProfileDir = '',
    [string]$ChromePath = ''
)

$ErrorActionPreference = 'Stop'
$scriptPath = $PSCommandPath
if (-not $scriptPath) { $scriptPath = $MyInvocation.MyCommand.Path }
$scriptRoot = [System.IO.Path]::GetDirectoryName($scriptPath)
. (Join-Path $scriptRoot 'profile-default.ps1')

if ([string]::IsNullOrWhiteSpace($ProfileDir)) {
    $scriptsDir = [System.IO.Directory]::GetParent($scriptRoot).FullName
    $projRoot = [System.IO.Directory]::GetParent($scriptsDir).FullName
    $ProfileDir = Resolve-ChromeProfileDir -Root $projRoot
}

function Find-Chrome {
    if ($ChromePath -and (Test-Path -LiteralPath $ChromePath)) { return $ChromePath }
    $candidates = @(
        'C:\Program Files\Google\Chrome\Application\chrome.exe',
        'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
        (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Google\Chrome\Application\chrome.exe')
    )
    foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) { return $c }
    }
    try {
        $live = @(Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $_.Path })
        if ($live.Count -gt 0) { return $live[0].Path }
    } catch { }
    try {
        $w = & where.exe chrome.exe 2>$null
        if ($w) { return @($w)[0].Trim() }
    } catch { }
    return $null
}

function Get-ProfileChrome {
    $want = $ProfileDir.TrimEnd('\').ToLower()
    try {
        return @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue |
            Where-Object {
                if (-not $_.CommandLine) { return $false }
                $m = [regex]::Match([string]$_.CommandLine, '--user-data-dir=(?:"([^"]+)"|(\S+))')
                if (-not $m.Success) { return $false }
                $dir = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
                return ($dir.TrimEnd('\').ToLower() -eq $want)
            })
    } catch { return @() }
}

function Get-ProfilePort {
    param($Proc)
    $m = [regex]::Match([string]$Proc.CommandLine, '--remote-debugging-port=(\d+)')
    if ($m.Success) { return [int]$m.Groups[1].Value }
    return 0
}

try {
    $running = @(Get-ProfileChrome)
    $main = @($running | Where-Object { $_.CommandLine -and $_.CommandLine -notlike '*--type=*' })

    if ($Action -eq 'status') {
        $rows = @()
        foreach ($p in $main) {
            $rows += [pscustomobject]@{ pid = [int]$p.ProcessId; port = (Get-ProfilePort -Proc $p) }
        }
        $out = [pscustomobject]@{
            chrome = (Find-Chrome)
            profile = $ProfileDir
            instances = $rows
        }
        Write-Output ($out | ConvertTo-Json -Depth 6 -Compress)
        exit 0
    }

    if ($Action -eq 'stop') {
        if ($main.Count -eq 0) { Write-Output 'STOPPED 0'; exit 0 }
        foreach ($p in $main) {
            try {
                $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
                if ($gp) { [void]$gp.CloseMainWindow() }
            } catch { }
        }
        $deadline = (Get-Date).AddSeconds(8)
        while ((Get-Date) -lt $deadline) {
            if (@(Get-ProfileChrome).Count -eq 0) { Write-Output 'STOPPED graceful'; exit 0 }
            Start-Sleep -Milliseconds 400
        }
        $left = @(Get-ProfileChrome)
        foreach ($p in $left) {
            try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { }
        }
        Write-Output ('STOPPED forced ' + $left.Count)
        exit 0
    }

    # start
    # 0.8.9：启动统一委托 chrome-guard，禁止绕过跨进程锁。
    $guardScript = $null
    foreach ($r in @($env:GLM_PROJECT_ROOT, (Get-Location).Path)) {
        if (-not $r) { continue }
        $candidate = Join-Path $r 'scripts\chrome-guard.mjs'
        if (Test-Path -LiteralPath $candidate) { $guardScript = $candidate; break }
    }
    if (-not $guardScript) {
        Write-Output 'START_DISABLED: run from the plugin project root or use start.bat'
        exit 3
    }
    $env:GLM_PROFILE_DIR = $ProfileDir
    $raw = & node $guardScript 'ensure' 2>&1
    Write-Output ((@($raw) | Out-String).Trim())
    if ($LASTEXITCODE -eq 0) { exit 0 }
    if ($LASTEXITCODE -eq 3) { exit 3 }
    exit 1
    if (-not $chrome) { Write-Output 'NO_CHROME'; exit 1 }

    if ($main.Count -gt 0) {
        $p = 0
        foreach ($one in $main) { $q = Get-ProfilePort -Proc $one; if ($q -gt 0) { $p = $q; break } }
        if ($p -eq $Port) { Write-Output ('REUSED port=' + $Port); exit 0 }
        Write-Output ('CONFLICT port=' + $p); exit 3
    }

    if (-not (Test-Path -LiteralPath $ProfileDir)) {
        New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
    }
    $chromeArgs = @(
        ('--remote-debugging-port=' + $Port),
        ('--user-data-dir=' + $ProfileDir),
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-session-crashed-bubble',
        '--hide-crash-restore-bubble'
    )
    Start-Process -FilePath $chrome -ArgumentList $chromeArgs | Out-Null
    Write-Output ('STARTED path=' + $chrome + ' port=' + $Port)
    exit 0
} catch {
    Write-Output ('ERROR ' + $_.Exception.Message)
    exit 1
}
