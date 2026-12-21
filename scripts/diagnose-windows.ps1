# DSH Windows login-browser diagnostics
# 用法：双击 diagnose-windows.cmd，或在 PowerShell 中执行：
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\diagnose-windows.ps1
# 可用 -BrowserPath 指定要测试的浏览器可执行文件。
param([string]$BrowserPath = "")

$ErrorActionPreference = "Continue"
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}
$script:Log = New-Object System.Collections.Generic.List[string]

function Write-Line {
  param([string]$Text = "")
  Write-Host $Text
  [void]$script:Log.Add([string]$Text)
}

function Combine-PathPart {
  param([string]$Base, [string]$Rest)
  if ([string]::IsNullOrWhiteSpace($Base)) { return "" }
  return [IO.Path]::Combine($Base, $Rest)
}

function Get-RegistryAppPath {
  param([string]$Exe)
  $roots = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths",
    "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths",
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths"
  )
  foreach ($root in $roots) {
    $key = Join-Path $root $Exe
    if (Test-Path -LiteralPath $key) {
      try {
        $item = Get-Item -LiteralPath $key -ErrorAction Stop
        $value = [string]$item.GetValue("")
        if ($value) {
          $value = $value.Trim().Trim('"')
          if ($value) { return $value }
        }
      } catch {}
    }
  }
  return ""
}

function Get-LocalJson {
  param([string]$Url, [int]$TimeoutMs = 1000)
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.UseProxy = $false
  $client = New-Object System.Net.Http.HttpClient -ArgumentList $handler
  $client.Timeout = [TimeSpan]::FromMilliseconds($TimeoutMs)
  try {
    return $client.GetStringAsync($Url).GetAwaiter().GetResult()
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }
}

function Test-BrowserCdp {
  param([string]$Name, [string]$Path, [int]$WaitSeconds = 20)
  Write-Line ""
  Write-Line ("=== 启动测试: {0} ===" -f $Name)
  Write-Line ("路径: {0}" -f $Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    Write-Line "结果: 文件不存在，跳过"
    return $false
  }

  $port = 0
  $listener = $null
  try {
    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList ([System.Net.IPAddress]::Loopback), 0
    $listener.Start()
    $port = [int]$listener.LocalEndpoint.Port
  } catch {
    Write-Line ("结果: 无法分配本地测试端口 - " + $_.Exception.Message)
    return $false
  } finally {
    if ($listener -ne $null) { try { $listener.Stop() } catch {} }
  }

  $profileDir = [IO.Path]::Combine([IO.Path]::GetTempPath(), "dsh-browser-test-" + [Guid]::NewGuid().ToString("N"))
  [void][IO.Directory]::CreateDirectory($profileDir)
  $argLine = ('--remote-debugging-port={0} --user-data-dir="{1}" --no-first-run --no-default-browser-check --disable-extensions --disable-background-networking --disable-sync --remote-allow-origins=* about:blank' -f $port, $profileDir)
  $proc = $null
  $ok = $false
  try {
    $proc = Start-Process -FilePath $Path -ArgumentList $argLine -PassThru
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $versionInfo = $null
    while ($sw.ElapsedMilliseconds -lt ($WaitSeconds * 1000)) {
      try {
        $raw = Get-LocalJson -Url ("http://127.0.0.1:{0}/json/version" -f $port) -TimeoutMs 800
        $versionInfo = $raw | ConvertFrom-Json
        $ok = $true
        break
      } catch {}
      if ($proc.HasExited) {
        # 有些浏览器的启动器会先退出，真正进程仍在。再给一次端口探测机会。
        Start-Sleep -Milliseconds 400
        try {
          $raw = Get-LocalJson -Url ("http://127.0.0.1:{0}/json/version" -f $port) -TimeoutMs 800
          $versionInfo = $raw | ConvertFrom-Json
          $ok = $true
          break
        } catch {}
        break
      }
      Start-Sleep -Milliseconds 300
    }
    if ($ok) {
      Write-Line ("结果: 成功，CDP 端口有响应（{0} ms）" -f $sw.ElapsedMilliseconds)
      if ($versionInfo -ne $null) {
        Write-Line ("Browser: {0}" -f $versionInfo.Browser)
        Write-Line ("Protocol: {0}" -f $versionInfo.'Protocol-Version')
      }
    } elseif ($proc.HasExited) {
      Write-Line ("结果: 失败，浏览器提前退出（退出码 {0}）" -f $proc.ExitCode)
    } else {
      Write-Line ("结果: 失败，{0} 秒内没有打开远程调试端口" -f $WaitSeconds)
    }
  } catch {
    Write-Line ("结果: 启动异常 - " + $_.Exception.Message)
  } finally {
    if ($proc -ne $null) {
      try { if (-not $proc.HasExited) { & taskkill.exe /PID $proc.Id /T /F 2>$null | Out-Null } } catch {}
    }
    Start-Sleep -Milliseconds 500
    try {
      Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profileDir) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    } catch {}
    Start-Sleep -Milliseconds 300
    try { Remove-Item -LiteralPath $profileDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}
  }
  return $ok
}

Write-Line "=========================================="
Write-Line "DSH Windows 登录浏览器诊断"
Write-Line "=========================================="
Write-Line ("时间: " + (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"))
Write-Line ("系统: " + [Environment]::OSVersion.VersionString)
Write-Line ("PowerShell: " + $PSVersionTable.PSVersion.ToString())
Write-Line ("用户: " + $env:USERNAME)
Write-Line ("TEMP: " + [IO.Path]::GetTempPath())
Write-Line ""

Write-Line "--- 环境变量 ---"
Write-Line ("DSH_LOGIN_BROWSER: " + $(if ($env:DSH_LOGIN_BROWSER) { $env:DSH_LOGIN_BROWSER } else { "(未设置)" }))
Write-Line ("HTTP_PROXY: " + $(if ($env:HTTP_PROXY) { $env:HTTP_PROXY } else { "(未设置)" }))
Write-Line ("HTTPS_PROXY: " + $(if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } else { "(未设置)" }))
Write-Line ""

$candidates = New-Object System.Collections.Generic.List[object]
$seen = @{}
function Add-Candidate {
  param([string]$Name, [string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return }
  $key = $Path.ToLowerInvariant()
  if ($seen.ContainsKey($key)) { return }
  $seen[$key] = $true
  [void]$candidates.Add([pscustomobject]@{ Name = $Name; Path = $Path })
}

if (-not [string]::IsNullOrWhiteSpace($env:DSH_LOGIN_BROWSER)) {
  Add-Candidate "自定义浏览器(DSH_LOGIN_BROWSER)" ($env:DSH_LOGIN_BROWSER).Trim()
}

$winExes = @(
  "chrome.exe", "msedge.exe", "Brave.exe", "vivaldi.exe", "opera.exe", "chromium.exe",
  "360ChromeX.exe", "360chrome.exe", "360se.exe", "QQBrowser.exe",
  "SogouExplorer.exe", "2345Explorer.exe", "liebao.exe", "Maxthon.exe", "UCBrowser.exe", "Quark.exe"
)
foreach ($exe in $winExes) {
  $fromReg = Get-RegistryAppPath -Exe $exe
  if ($fromReg) { Add-Candidate ($exe -replace '\.exe$', '') $fromReg }
}

$pf = $env:ProgramFiles
$pf86 = ${env:ProgramFiles(x86)}
$local = $env:LOCALAPPDATA
$roam = $env:APPDATA
Add-Candidate "Chrome" (Combine-PathPart $pf "Google\Chrome\Application\chrome.exe")
Add-Candidate "Chrome" (Combine-PathPart $pf86 "Google\Chrome\Application\chrome.exe")
Add-Candidate "Chrome" (Combine-PathPart $local "Google\Chrome\Application\chrome.exe")
Add-Candidate "Chromium" (Combine-PathPart $local "Chromium\Application\chrome.exe")
Add-Candidate "Chromium" (Combine-PathPart $pf "Chromium\Application\chrome.exe")
Add-Candidate "Brave" (Combine-PathPart $pf "BraveSoftware\Brave-Browser\Application\brave.exe")
Add-Candidate "Brave" (Combine-PathPart $local "BraveSoftware\Brave-Browser\Application\brave.exe")
Add-Candidate "Vivaldi" (Combine-PathPart $local "Vivaldi\Application\vivaldi.exe")
Add-Candidate "Opera" (Combine-PathPart $local "Programs\Opera\opera.exe")
Add-Candidate "Opera" (Combine-PathPart $roam "Opera Software\Opera Stable\opera.exe")
Add-Candidate "Edge" (Combine-PathPart $pf86 "Microsoft\Edge\Application\msedge.exe")
Add-Candidate "Edge" (Combine-PathPart $pf "Microsoft\Edge\Application\msedge.exe")
Add-Candidate "360极速浏览器X" (Combine-PathPart $local "360ChromeX\Chrome\Application\360ChromeX.exe")
Add-Candidate "360浏览器" (Combine-PathPart $local "360Chrome\Chrome\Application\360chrome.exe")
Add-Candidate "360安全浏览器" (Combine-PathPart $roam "secoresdk\360se6\Application\360se.exe")
Add-Candidate "QQ浏览器" (Combine-PathPart $local "Tencent\QQBrowser\Application\QQBrowser.exe")
Add-Candidate "搜狗浏览器" (Combine-PathPart $local "SogouExplorer\SogouExplorer.exe")
Add-Candidate "2345浏览器" (Combine-PathPart $local "2345Explorer\2345Explorer.exe")
Add-Candidate "猎豹浏览器" (Combine-PathPart $local "liebao\liebao.exe")
Add-Candidate "Maxthon" (Combine-PathPart $roam "Maxthon3\Bin\Maxthon.exe")
Add-Candidate "UC浏览器" (Combine-PathPart $local "UCBrowser\Application\UCBrowser.exe")
Add-Candidate "夸克浏览器" (Combine-PathPart $local "Quark\Quark.exe")

Write-Line "--- Edge 远程调试策略 ---"
$edgePolicySeen = $false
foreach ($policyKey in @("HKLM:\SOFTWARE\Policies\Microsoft\Edge", "HKCU:\SOFTWARE\Policies\Microsoft\Edge")) {
  if (Test-Path -LiteralPath $policyKey) {
    try {
      $props = Get-ItemProperty -LiteralPath $policyKey -ErrorAction Stop
      if ($props.PSObject.Properties.Name -contains "RemoteDebuggingAllowed") {
        $edgePolicySeen = $true
        Write-Line ("{0} RemoteDebuggingAllowed = {1}" -f $policyKey, $props.RemoteDebuggingAllowed)
        if ([int]$props.RemoteDebuggingAllowed -eq 0) {
          Write-Line "  -> 此策略禁用了 Edge 远程调试，Edge 会停在 about:blank；请改用 Chrome，或让管理员启用该策略。"
        }
      }
    } catch {}
  }
}
if (-not $edgePolicySeen) { Write-Line "未发现 RemoteDebuggingAllowed 策略（默认允许远程调试）" }
Write-Line ""

Write-Line "--- 插件会尝试的浏览器路径 ---"
$existing = @()
foreach ($c in $candidates) {
  $exists = Test-Path -LiteralPath $c.Path -PathType Leaf
  $mark = if ($exists) { "[存在]" } else { "[不存在]" }
  Write-Line ("{0} {1}  {2}" -f $mark, $c.Name, $c.Path)
  if ($exists) { $existing += $c }
}
if ($existing.Count -eq 0) {
  Write-Line ""
  Write-Line "没有在插件候选路径中找到浏览器。请安装 Chrome 或 Edge 后重试。"
  Write-Line "如果浏览器装在其它位置，请设置环境变量 DSH_LOGIN_BROWSER 指向 chrome.exe / msedge.exe 的绝对路径。"
}

Write-Line ""
Write-Line "--- PATH 中的浏览器（供参考） ---"
$pathFound = $false
foreach ($name in @("chrome.exe", "msedge.exe", "brave.exe", "chromium.exe", "chrome-beta.exe")) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd -ne $null) {
    $pathFound = $true
    Write-Line ("{0} -> {1}" -f $name, $cmd.Source)
  }
}
if (-not $pathFound) { Write-Line "(PATH 中没有找到常见浏览器命令)" }

$tests = @()
if ($BrowserPath -ne "") {
  Write-Line ""
  Write-Line ("--- 使用参数指定浏览器 ---`n" + $BrowserPath)
  $tests += [pscustomobject]@{ Name = "参数指定"; Path = $BrowserPath }
} else {
  foreach ($c in $existing) { $tests += $c }
}
if ($tests.Count -gt 0) {
  Write-Line ""
  Write-Line "即将短暂启动浏览器窗口做调试端口测试，测试结束后会自动关闭。"
}
foreach ($c in $tests) {
  $ok = Test-BrowserCdp -Name $c.Name -Path $c.Path
  if ($ok -and $existing.Count -gt 0 -and $c.Path -eq $existing[0].Path) {
    Write-Line "提示: 这是插件默认会选择的第一个浏览器。"
  }
}

Write-Line ""
Write-Line "--- 登录域名网络检测 ---"
$loginHost = "yybadaccess.3g.qq.com"
try {
  $addrs = [System.Net.Dns]::GetHostAddresses($loginHost)
  Write-Line ("DNS {0}: {1}" -f $loginHost, (($addrs | ForEach-Object { $_.IPAddressToString }) -join ", "))
} catch {
  Write-Line ("DNS {0}: 解析失败 - {1}" -f $loginHost, $_.Exception.Message)
}
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect($loginHost, 443, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(5000, $false)) {
    $tcp.EndConnect($iar)
    Write-Line "TCP 443: 可连接"
  } else {
    Write-Line "TCP 443: 连接超时"
  }
  $tcp.Close()
} catch {
  Write-Line ("TCP 443: 失败 - " + $_.Exception.Message)
}
try {
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.UseProxy = $false
  $client = New-Object System.Net.Http.HttpClient -ArgumentList $handler
  $client.Timeout = [TimeSpan]::FromSeconds(10)
  try {
    $resp = $client.GetAsync("https://" + $loginHost + "/").GetAwaiter().GetResult()
    Write-Line ("HTTPS: 可连接，HTTP 状态 " + [int]$resp.StatusCode)
    $resp.Dispose()
  } finally {
    $client.Dispose()
    $handler.Dispose()
  }
} catch {
  Write-Line ("HTTPS: 失败 - " + $_.Exception.Message)
}

Write-Line ""
Write-Line "--- 提示 ---"
Write-Line "1. 如果这里没有 [存在] 的浏览器：安装 Chrome/Edge，或设置 DSH_LOGIN_BROWSER 指向可执行文件。"
Write-Line "2. 如果存在但启动测试失败：可能是浏览器不接受远程调试，或被安全软件/企业策略拦截；换 Chrome/Edge。"
Write-Line "3. 如果浏览器测试成功但窗口白屏：检查 DNS / HTTPS 是否失败，或换网络/关闭代理/VPN 后重试。"
Write-Line "4. 把本脚本生成的 txt 日志发给开发者即可定位。"

$logPath = ""
try {
  $logPath = [IO.Path]::Combine($PSScriptRoot, ("dsh-browser-diagnose-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".txt"))
  [IO.File]::WriteAllLines($logPath, $script:Log, (New-Object System.Text.UTF8Encoding -ArgumentList $true))
} catch {
  try {
    $logPath = [IO.Path]::Combine([IO.Path]::GetTempPath(), ("dsh-browser-diagnose-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".txt"))
    [IO.File]::WriteAllLines($logPath, $script:Log, (New-Object System.Text.UTF8Encoding -ArgumentList $true))
  } catch {}
}
Write-Host ""
if ($logPath) { Write-Host ("诊断日志已保存: " + $logPath) } else { Write-Host "诊断日志保存失败，请手动复制以上内容。" }
