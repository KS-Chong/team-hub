# team-hub 办公室:只给本机用的小服务。网页读各楼层的快照、把按钮操作写成文件,Claude 窗口 5 秒内照着做。
# 只听 localhost;每个请求都要带对的钥匙(k=...),Host 也只认 localhost。
param([int]$Port, [string]$Token, [string]$Dir, [string]$Html)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() } catch { exit 0 }  # 端口有人用了 = 别的窗口已经开着服务

$actions = Join-Path $Dir 'actions'
if (-not (Test-Path $actions)) { New-Item -ItemType Directory -Path $actions | Out-Null }

function Beat {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  [IO.File]::WriteAllText((Join-Path $Dir 'server.json'), "{""pid"":$PID,""port"":$Port,""at"":$now}", $utf8)
}

function Send($ctx, [int]$code, [string]$type, [string]$text) {
  $bytes = $utf8.GetBytes($text)
  $ctx.Response.StatusCode = $code
  $ctx.Response.ContentType = $type
  $ctx.Response.Headers.Add('Cache-Control', 'no-store')
  $ctx.Response.Headers.Add('X-Content-Type-Options', 'nosniff')
  $ctx.Response.ContentLength64 = $bytes.Length
  $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $ctx.Response.Close()
}

# 像素素材:只给 assets 目录里的 png,路径只认字母数字下划线
$assets = [IO.Path]::GetFullPath((Join-Path (Split-Path $Html) 'assets'))
function SendPng($ctx, [string]$rel) {
  $full = [IO.Path]::GetFullPath((Join-Path $assets $rel))
  if (-not $full.StartsWith($assets + [IO.Path]::DirectorySeparatorChar) -or -not (Test-Path -LiteralPath $full -PathType Leaf)) {
    Send $ctx 404 'text/plain; charset=utf-8' 'not found'; return
  }
  $bytes = [IO.File]::ReadAllBytes($full)
  $ctx.Response.StatusCode = 200
  $ctx.Response.ContentType = 'image/png'
  $ctx.Response.Headers.Add('Cache-Control', 'max-age=3600')
  $ctx.Response.Headers.Add('X-Content-Type-Options', 'nosniff')
  $ctx.Response.ContentLength64 = $bytes.Length
  $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $ctx.Response.Close()
}

Beat
while ($listener.IsListening) {
  $task = $listener.GetContextAsync()
  while (-not $task.Wait(5000)) { Beat }
  Beat
  $ctx = $task.Result
  try {
    $req = $ctx.Request
    $hostOk = $req.Url.Host -eq 'localhost' -or $req.Url.Host -eq '127.0.0.1'
    if (-not $hostOk -or $req.QueryString['k'] -ne $Token) { Send $ctx 403 'text/plain; charset=utf-8' 'forbidden'; continue }
    $path = $req.Url.AbsolutePath
    if ($req.HttpMethod -eq 'GET' -and ($path -eq '/' -or $path -eq '/index.html')) {
      Send $ctx 200 'text/html; charset=utf-8' ([IO.File]::ReadAllText($Html, $utf8))
    } elseif ($req.HttpMethod -eq 'GET' -and $path -match '^/assets/((?:[A-Za-z0-9_]+/)*[A-Za-z0-9_]+\.png)$') {
      SendPng $ctx $Matches[1]
    } elseif ($req.HttpMethod -eq 'GET' -and $path -eq '/state') {
      $parts = @()
      foreach ($f in Get-ChildItem -Path $Dir -Filter 'floor-*.json' -File) {
        $parts += [IO.File]::ReadAllText($f.FullName, $utf8)
      }
      $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
      Send $ctx 200 'application/json; charset=utf-8' ("{""now"":$now,""floors"":[" + ($parts -join ',') + "]}")
    } elseif ($req.HttpMethod -eq 'POST' -and $path -eq '/action') {
      if ($req.ContentLength64 -gt 20000) { Send $ctx 413 'text/plain; charset=utf-8' 'too large'; continue }
      $reader = New-Object IO.StreamReader($req.InputStream, $utf8)
      $body = $reader.ReadToEnd()
      $null = $body | ConvertFrom-Json  # 不是 JSON 就进 catch
      $name = 'A-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 6) + '.json'
      [IO.File]::WriteAllText((Join-Path $actions $name), $body, $utf8)
      Send $ctx 200 'application/json; charset=utf-8' '{"ok":true}'
    } else {
      Send $ctx 404 'text/plain; charset=utf-8' 'not found'
    }
  } catch {
    try { Send $ctx 400 'text/plain; charset=utf-8' 'bad request' } catch {}
  }
}
