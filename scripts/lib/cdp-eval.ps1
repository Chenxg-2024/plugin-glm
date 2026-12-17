param(
    [Parameter(Mandatory = $true)][string]$WsUrl,
    [Parameter(Mandatory = $true)][string]$ExprFile,
    [int]$TimeoutSec = 20
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

try {
    $expression = [System.IO.File]::ReadAllText($ExprFile)
    $payload = @{
        id = 1
        method = 'Runtime.evaluate'
        params = @{
            expression = $expression
            returnByValue = $true
            awaitPromise = $true
            userGesture = $true
        }
    } | ConvertTo-Json -Depth 8 -Compress

    $client = New-Object System.Net.WebSockets.ClientWebSocket
    $ct = [System.Threading.CancellationToken]::None
    $connect = $client.ConnectAsync([Uri]$WsUrl, $ct)
    if (-not $connect.Wait(8000)) { throw '连接 CDP 超时' }

    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
    $send = $client.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $ct)
    if (-not $send.Wait(8000)) { throw '发送 CDP 请求超时' }

    $buffer = New-Object byte[] 262144
    $sb = New-Object System.Text.StringBuilder
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $done = $false
    while (-not $done -and (Get-Date) -lt $deadline) {
        $recvSeg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buffer)
        $task = $client.ReceiveAsync($recvSeg, $ct)
        if (-not $task.Wait(5000)) { continue }
        $res = $task.Result
        if ($res.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { break }
        [void]$sb.Append([System.Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count))
        if ($res.EndOfMessage) {
            $text = $sb.ToString()
            if ($text -match '^\s*\{"id"\s*:\s*1') { $done = $true }
        }
    }
    if (-not $done) { throw '等待 CDP 结果超时' }
    $client.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $ct).Wait(2000) | Out-Null
    Write-Output $sb.ToString()
} catch {
    Write-Output (@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress)
    exit 1
}
