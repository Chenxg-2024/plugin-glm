param(
    [ValidateSet('show', 'hide')][string]$Action = 'show',
    [string]$ProfileDir = '',
    [long]$Hwnd = 0,
    [int]$TargetPid = 0
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'profile-default.ps1')

if (-not ('GlmWinEnum.Helper' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class GlmWinEnum {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);

    public static string Apply(uint[] pids, bool show) {
        var found = new List<string>();
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            if (Array.IndexOf(pids, pid) < 0) return true;
            var sb = new StringBuilder(512);
            GetWindowText(h, sb, 512);
            if (sb.Length == 0) return true;
            if (show) { ShowWindow(h, 9); SetForegroundWindow(h); }
            else { ShowWindow(h, 0); }
            found.Add(pid.ToString() + ":" + h.ToInt64().ToString());
            return true;
        }, IntPtr.Zero);
        return string.Join(",", found.ToArray());
    }
}
'@ -ErrorAction Stop
}

if ($Hwnd -gt 0) {
    if ($Action -eq 'hide') {
        [GlmWinEnum]::ShowWindow([IntPtr]$Hwnd, 0) | Out-Null
        Write-Output ('HIDDEN hwnd=' + $Hwnd)
    } else {
        [GlmWinEnum]::ShowWindow([IntPtr]$Hwnd, 9) | Out-Null
        [GlmWinEnum]::SetForegroundWindow([IntPtr]$Hwnd) | Out-Null
        Write-Output ('SHOWN hwnd=' + $Hwnd)
    }
    exit 0
}

if ([string]::IsNullOrWhiteSpace($ProfileDir)) {
    $projRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $ProfileDir = Resolve-ChromeProfileDir -Root $projRoot
}
$want = $ProfileDir.TrimEnd('\').ToLower()
$pids = @()
if ($TargetPid -gt 0) {
    $pids = @([uint32]$TargetPid)
} else {
    try {
        $pids = @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
            if (-not $_.CommandLine) { return $false }
            $m = [regex]::Match([string]$_.CommandLine, '--user-data-dir=(?:"([^"]+)"|(\S+))')
            if (-not $m.Success) { return $false }
            $dir = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
            return ($dir.TrimEnd('\').ToLower() -eq $want)
        } | ForEach-Object { [uint32]$_.ProcessId })
    } catch { }
}

if ($pids.Count -eq 0) { Write-Output 'NO_PROCESS'; exit 2 }

$show = ($Action -eq 'show')
$result = [GlmWinEnum]::Apply($pids, $show)
if ([string]::IsNullOrWhiteSpace($result)) { Write-Output 'NO_WINDOW'; exit 2 }
$verb = if ($show) { 'SHOWN ' } else { 'HIDDEN ' }
Write-Output ($verb + $result)
