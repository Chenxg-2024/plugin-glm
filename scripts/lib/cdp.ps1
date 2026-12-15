param(
    [Parameter(Mandatory = $true)][string]$WsUrl,
    [string]$Method = '',
    [string]$ParamsFile = '',
    [string]$CommandsFile = '',
    [int]$TimeoutSec = 600
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Invoke-CdpSequence {
    param([object[]]$Commands)

    $client = New-Object System.Net.WebSockets.ClientWebSocket
    $ct = [System.Threading.CancellationToken]::None
    $connect = $client.ConnectAsync([Uri]$WsUrl, $ct)
    if (-not $connect.Wait(10000)) { throw 'CDP connect timeout' }

    $results = @()
    $prev = $null
    for ($i = 0; $i -lt $Commands.Count; $i++) {
        $cmd = $Commands[$i]
        $methodName = [string]$cmd.method
        if ($null -eq $cmd.params) {
            $paramJson = '{}'
        } else {
            $paramJson = $cmd.params | ConvertTo-Json -Depth 16 -Compress
        }

        if ($prev -and $paramJson -match '\$\{prev\.') {
            $found = [regex]::Matches($paramJson, '"\$\{prev\.([\w\.]+)\}"')
            foreach ($hit in $found) {
                $node = $prev
                foreach ($part in ($hit.Groups[1].Value -split '\.')) {
                    $node = $node.$part
                }
                if ($node -is [int] -or $node -is [long]) {
                    $val = [string]$node
                } else {
                    $val = ConvertTo-Json ([string]$node) -Compress
                }
                $paramJson = $paramJson.Replace($hit.Value, $val)
            }
        }

        $payload = '{"id":' + ($i + 1) + ',"method":' + (ConvertTo-Json $methodName -Compress) + ',"params":' + $paramJson + '}'
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
        $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
        $send = $client.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct)
        if (-not $send.Wait(10000)) { throw 'CDP send timeout' }

        $buffer = New-Object byte[] 1048576
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        $reply = $null
        while (-not $reply -and (Get-Date) -lt $deadline) {
            $sb = New-Object System.Text.StringBuilder
            $endOfMessage = $false
            while (-not $endOfMessage) {
                $recvSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buffer)
                $task = $client.ReceiveAsync($recvSeg, $ct)
                while (-not $task.IsCompleted) {
                    if ((Get-Date) -gt $deadline) { throw 'CDP result timeout' }
                    Start-Sleep -Milliseconds 200
                }
                $res = $task.Result
                if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { throw 'CDP closed' }
                [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count))
                $endOfMessage = $res.EndOfMessage
            }
            $text = $sb.ToString()
            try {
                $obj = $text | ConvertFrom-Json
            } catch {
                continue
            }
            if ($obj.id -eq ($i + 1)) { $reply = $obj }
        }
        if (-not $reply) { throw 'CDP result timeout' }
        $results += $reply
        $prev = $reply
    }

    try { $client.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(2000) | Out-Null } catch { }
    return $results
}

try {
    if ($CommandsFile -and (Test-Path -LiteralPath $CommandsFile)) {
        $raw = [System.IO.File]::ReadAllText($CommandsFile)
        $parsed = $raw | ConvertFrom-Json
        $commands = @()
        foreach ($item in @($parsed)) { $commands += ,$item }
    } else {
        $paramsObj = $null
        if ($ParamsFile -and (Test-Path -LiteralPath $ParamsFile)) {
            $raw = [System.IO.File]::ReadAllText($ParamsFile)
            if ($raw.Trim()) { $paramsObj = $raw | ConvertFrom-Json }
        }
        $commands = @([pscustomobject]@{ method = $Method; params = $paramsObj })
    }

    $results = Invoke-CdpSequence -Commands $commands
    if ($commands.Count -eq 1) {
        Write-Output ($results[0] | ConvertTo-Json -Depth 24 -Compress)
    } else {
        Write-Output ($results | ConvertTo-Json -Depth 24 -Compress)
    }
} catch {
    Write-Output (@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
    exit 1
}
