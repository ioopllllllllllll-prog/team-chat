# Lends models from the Ollama app on this PC to the friends on one Team chat link.
# It only calls out to that link and to Ollama on this PC. It can chat with the models chosen below, and nothing else:
# it can't open files, install anything, or change your models. Close this window to stop.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = 'Tls12'
[Net.ServicePointManager]::Expect100Continue = $false
$site = $env:TC_SITE
$ollama = 'http://127.0.0.1:11434'
if ($env:TC_OLLAMA) { $ollama = $env:TC_OLLAMA }
$utf8 = New-Object Text.UTF8Encoding $false

function New-Call($url, $method, $body, $seconds) {
  $r = [Net.HttpWebRequest]::Create($url)
  $r.Method = $method; $r.Timeout = $seconds * 1000; $r.ReadWriteTimeout = 600000; $r.UserAgent = 'TeamChatHelper'
  if ($method -eq 'POST') { $r.ContentType = 'application/json' }
  return $r
}
function Add-Body($r, $body) {
  $b = $utf8.GetBytes($body)
  $r.ContentLength = $b.Length
  $s = $r.GetRequestStream(); $s.Write($b, 0, $b.Length); $s.Close()
}
function Read-Answer($r) {
  $res = $r.GetResponse()
  try { return (New-Object IO.StreamReader($res.GetResponseStream(), $utf8)).ReadToEnd() } finally { $res.Close() }
}
function Send-Site($path, $body, $job, $end) {
  $r = New-Call ($site + $path) 'POST' $body 60
  $r.Headers.Add('Authorization', 'Bearer ' + $env:TC_KEY)
  if ($job) { $r.Headers.Add('X-Job', $job) }
  if ($end) { $r.Headers.Add('X-End', '1') }
  Add-Body $r $body
  return ConvertFrom-Json (Read-Answer $r)
}
function Get-Status($e) {
  $x = $e.Exception
  while ($x) { if ($x -is [Net.WebException] -and $x.Response) { return [int]$x.Response.StatusCode }; $x = $x.InnerException }
  return 0
}

# Asks Ollama, and passes the words on a few times a second.
function Invoke-Job($job) {
  $ask = ConvertFrom-Json $job.body
  if ($lend -notcontains $ask.model) { [void](Send-Site '/lend/part' '{"error":"That model is not lent."}' $job.id $true); return }
  Write-Host ("{0:HH:mm}  Answering with {1}..." -f (Get-Date), $ask.model)
  $r = New-Call ($ollama + '/api/chat') 'POST' $null 600
  $res = $null; $end = $false
  try {
    Add-Body $r $job.body
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $wait = $r.GetResponseAsync()
    # Loading a model can take a while. Say "still here" meanwhile, and hear if the person gave up.
    while (-not $wait.IsCompleted) {
      Start-Sleep -Milliseconds 100
      if ($clock.ElapsedMilliseconds -gt 4000) { if ((Send-Site '/lend/part' '' $job.id $false).stop) { return }; $clock.Restart() }
    }
    if ($wait.IsFaulted) { throw $wait.Exception }
    $res = $wait.Result
    $in = New-Object IO.StreamReader($res.GetResponseStream(), $utf8)
    $text = New-Object Text.StringBuilder
    $next = $in.ReadLineAsync()
    while ($true) {
      if ($next.IsCompleted) {
        if ($null -eq $next.Result) { break }
        [void]$text.Append($next.Result).Append("`n")
        $next = $in.ReadLineAsync()
      } else { Start-Sleep -Milliseconds 20 }
      if (($text.Length -and $clock.ElapsedMilliseconds -gt 400) -or $clock.ElapsedMilliseconds -gt 4000) {
        $say = $text.ToString(); [void]$text.Clear()
        if ((Send-Site '/lend/part' $say $job.id $false).stop) { return }
        $clock.Restart()
      }
    }
    $end = $true
    [void](Send-Site '/lend/part' $text.ToString() $job.id $true)
  } catch {
    if ((Get-Status $_) -eq 401) { throw }
    if (-not $end) { [void](Send-Site '/lend/part' '{"error":"Ollama could not answer."}' $job.id $true) }
  } finally {
    $r.Abort()
    if ($res) { $res.Close() }
  }
}

Write-Host ''
Write-Host '  Lend your models to Team chat'
Write-Host "  $site"
Write-Host ''
try { $tags = ConvertFrom-Json (Read-Answer (New-Call ($ollama + '/api/tags') 'GET' $null 10)) }
catch { Write-Host "  Ollama isn't running. Open the Ollama app (free from ollama.com), then open this file again."; return }
$have = @($tags.models | Where-Object { $_.name -notmatch 'cloud|embed' })
if (-not $have.Count) { Write-Host "  You have no models yet. Download one in Ollama first, then open this file again."; return }
for ($i = 0; $i -lt $have.Count; $i++) { Write-Host ("  {0}. {1}  ({2:N1} GB)" -f ($i + 1), $have[$i].name, ($have[$i].size / 1e9)) }
Write-Host ''
Write-Host '  People on that link will be able to chat with the models you lend. Your PC does the work.'
$pick = Read-Host '  Press Enter to lend all of them, or type numbers like 1 3'
if ($pick.Trim()) { $n = @([regex]::Matches($pick, '\d+') | ForEach-Object { [int]$_.Value }); $have = @(for ($i = 0; $i -lt $have.Count; $i++) { if ($n -contains ($i + 1)) { $have[$i] } }) }
if (-not $have.Count) { Write-Host '  Nothing chosen, so nothing is lent.'; return }
$lend = @($have | ForEach-Object { $_.name })
$hello = ConvertTo-Json -Compress -Depth 4 @{ models = @($have | ForEach-Object { @{ name = $_.name; size = $_.size } }) }

$bad = 0; $here = $false
while ($true) {
  try {
    if (-not $here) {
      $me = Send-Site '/lend/hello' $hello
      Write-Host ''
      Write-Host "  Lending $($me.count) as `"$($me.from)`". Keep this window open. Close it to stop."
      Write-Host ''
      $here = $true
    }
    $job = Send-Site '/lend/next' '{}'
    $bad = 0
    if ($job.id) { Invoke-Job $job }
  } catch {
    $here = $false
    if ((Get-Status $_) -eq 401) { Write-Host '  The link was closed, or you were removed. Get a new helper from the page to lend again.'; return }
    if (++$bad -ge 8) { Write-Host "  Can't reach Team chat any more. It may have been closed."; return }
    Start-Sleep -Seconds 5
  }
}
