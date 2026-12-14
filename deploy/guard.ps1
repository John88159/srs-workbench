# AI 行业拆解工作台 · 守护脚本
# 作用：Node 服务或 ngrok 隧道任意一个挂了/机器重启，都会自动拉起来。
# 由计划任务每 5 分钟执行一次，也可以手动双击运行。

$ErrorActionPreference = 'SilentlyContinue'

$AppDir  = 'C:\Users\86159.YUYUELIANG\Doubao\chats\2026-12-12\new-chat-2\02_SaaS_行业拆解工作台'
$NgrkExe = 'C:\Users\86159.YUYUELIANG\AppData\Local\Programs\Python\Python313\Scripts\ngrok.exe'
$Domain  = 'https://lugged-caretaker-underuse.ngrok-free.dev'
$LogFile = Join-Path $AppDir 'data\guard.log'

function Write-Log($msg) {
    $line = ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
}

# ---- 1. Node 服务 ----
$svcOk = $false
try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8787/api/plans' -TimeoutSec 5 -UseBasicParsing
    $svcOk = ($r.StatusCode -eq 200)
} catch { $svcOk = $false }

if (-not $svcOk) {
    Write-Log 'node 服务无响应，重启'
    Start-Process -FilePath 'node' `
        -ArgumentList 'server/index.mjs' `
        -WorkingDirectory $AppDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $AppDir 'data\server.log') `
        -RedirectStandardError  (Join-Path $AppDir 'data\server.err')
    Start-Sleep -Seconds 3
} else {
    Write-Log 'node 服务正常'
}

# ---- 2. ngrok 隧道 ----
$tunnelOk = $false
$publicUrl = ''
try {
    $api = Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -TimeoutSec 5
    $t = $api.tunnels | Select-Object -First 1
    if ($t -and $t.public_url) { $tunnelOk = $true; $publicUrl = $t.public_url }
} catch { $tunnelOk = $false }

if (-not $tunnelOk) {
    Write-Log 'ngrok 隧道不在，拉起'
    Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
    Start-Process -FilePath $NgrkExe `
        -ArgumentList 'http', '8787', "--url=$Domain", '--log', 'stdout', '--log-format', 'logfmt' `
        -WindowStyle Hidden `
        -RedirectStandardOutput (Join-Path $AppDir 'data\ngrok.log') `
        -RedirectStandardError  (Join-Path $AppDir 'data\ngrok.err')
    Start-Sleep -Seconds 8
    try {
        $api2 = Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -TimeoutSec 5
        $publicUrl = ($api2.tunnels | Select-Object -First 1).public_url
        Write-Log "隧道已恢复: $publicUrl"
    } catch {
        Write-Log '隧道拉起失败，下一轮重试'
    }
} else {
    Write-Log "隧道正常: $publicUrl"
}

# ---- 3. 自检公网 ----
if ($publicUrl) {
    try {
        $h = @{ 'ngrok-skip-browser-warning' = '1'; 'User-Agent' = 'Mozilla/5.0' }
        $pr = Invoke-WebRequest -Uri "$publicUrl/api/plans" -Headers $h -TimeoutSec 25 -UseBasicParsing
        Write-Log "公网自检 $($pr.StatusCode)"
    } catch {
        Write-Log "公网自检失败: $($_.Exception.Message)"
    }
}