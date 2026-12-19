# Default Chrome profile under the user's home directory (C:) + "chrome-profile".
# Windows PowerShell 5.1 sets $HOME to the Documents folder; walk up one level in that case
# so this matches Node os.homedir() on Windows.
function Get-DefaultChromeProfileDir {
    $base = $HOME
    if ([string]::IsNullOrWhiteSpace($base)) { $base = (Get-Location).Path }
    if ((Split-Path -Leaf $base) -ieq 'Documents') { $base = Split-Path -Parent $base }
    return (Join-Path $base 'chrome-profile')
}

function Read-PluginJson {
    param([string]$Path)
    try {
        if (Test-Path -LiteralPath $Path) {
            return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
        }
    } catch { }
    return $null
}

$script:PluginProfileRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Get-FirstNonEmptyString {
    param($Obj, [string[]]$Names)
    if ($null -eq $Obj) { return '' }
    foreach ($n in $Names) {
        try {
            $v = $Obj.$n
            if ($null -ne $v -and ([string]$v).Trim()) { return ([string]$v).Trim() }
        } catch { }
    }
    return ''
}

# Resolve order: output/profile.json > config.json (incl. legacy field aliases; first migration) > launcher-state.json (legacy fallback) > default user home.
function Resolve-ChromeProfileDir {
    param([string]$Root = '')
    if ([string]::IsNullOrWhiteSpace($Root)) { $Root = $script:PluginProfileRoot }
    $profile = Read-PluginJson (Join-Path (Join-Path $Root 'output') 'profile.json')
    if ($profile) {
        $pd = Get-FirstNonEmptyString $profile @('profileDir')
        if ($pd) { return $pd }
    }
    $cfg = Read-PluginJson (Join-Path $Root 'config.json')
    if ($cfg) {
        $cd = Get-FirstNonEmptyString $cfg @('chromeProfileDir', 'chromeUserDataDir', 'userDataDir', 'profileDir', 'chrome_profile_dir')
        if ($cd) { return $cd }
    }
    $st = Read-PluginJson (Join-Path (Join-Path $Root 'output') 'launcher-state.json')
    if ($st) {
        $sp = Get-FirstNonEmptyString $st @('profile')
        if ($sp) { return $sp }
    }
    return Get-DefaultChromeProfileDir
}
