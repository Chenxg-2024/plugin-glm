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

# Resolve order: output/profile.json > config.json (first migration) > default user home.
function Resolve-ChromeProfileDir {
    param([string]$Root = '')
    if ([string]::IsNullOrWhiteSpace($Root)) { $Root = $script:PluginProfileRoot }
    $profile = Read-PluginJson (Join-Path (Join-Path $Root 'output') 'profile.json')
    if ($profile -and $profile.profileDir -and ([string]$profile.profileDir).Trim()) {
        return ([string]$profile.profileDir).Trim()
    }
    $cfg = Read-PluginJson (Join-Path $Root 'config.json')
    if ($cfg -and $cfg.chromeProfileDir -and ([string]$cfg.chromeProfileDir).Trim()) {
        return ([string]$cfg.chromeProfileDir).Trim()
    }
    return Get-DefaultChromeProfileDir
}
