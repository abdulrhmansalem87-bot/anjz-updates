# ============================================================
#  ANJZ installer — سطر واحد، مفيش توكن، مفيش خطوات يدوية
#  powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/abdulrhmansalem87-bot/anjz-updates/main/install-anjz.ps1 | iex"
#  بينزّل الأجزاء من البيان، بيتحقق من كل جزء (sha256 لو موجود، وإلا md5)،
#  بيجمعهم، بيتحقق من الحجم والبصمة النهائية، وبعدين بيفتح الإنستولر.
# ============================================================
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$repo = 'abdulrhmansalem87-bot/anjz-updates'
$api  = "https://api.github.com/repos/$repo"
$hdr  = @{ 'User-Agent' = 'anjz-install'; 'X-GitHub-Api-Version' = '2022-11-28' }
$tmp  = Join-Path $env:TEMP ("anjz-" + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
  # البيان من الـAPI مش raw (raw بيرجّع كاش قديم)
  $r = Invoke-RestMethod "$api/contents/version.json?ref=main" -Headers $hdr
  $raw = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(($r.content -replace '\s','')))
  $man = $raw | ConvertFrom-Json
  $inst = $man.installer
  if (-not $inst) { throw "البيان مفيهوش installer" }
  $parts = @($inst.parts)
  if ($parts.Count -lt 1) { throw "البيان مفيهوش أجزاء" }

  Write-Host ""
  Write-Host "أنجز — النسخة $($man.version) · $($inst.name) · $([math]::Round($inst.size/1MB,1)) ميجا · $($parts.Count) جزء"
  Write-Host ""

  $i = 0
  foreach ($p in $parts) {
    $i++
    $dst = Join-Path $tmp ("p{0:D2}" -f $i)
    Write-Host "  بينزّل $i/$($parts.Count) …"
    Invoke-WebRequest -Uri $p.url -OutFile $dst -UseBasicParsing
    $len = (Get-Item $dst).Length
    if ($p.size -and $len -ne [int64]$p.size) { throw "حجم الجزء $($p.name) غلط: $len مش $($p.size)" }
    if ($p.sha256) {
      $h = (Get-FileHash $dst -Algorithm SHA256).Hash.ToLower()
      if ($h -ne ([string]$p.sha256).ToLower()) { throw "sha256 غلط للجزء $($p.name)" }
    } elseif ($p.md5) {
      $h = (Get-FileHash $dst -Algorithm MD5).Hash.ToLower()
      if ($h -ne ([string]$p.md5).ToLower()) { throw "md5 غلط للجزء $($p.name)" }
    }
  }

  $exe = Join-Path $tmp $inst.name
  $o = [IO.File]::Create($exe)
  try {
    for ($j = 1; $j -le $parts.Count; $j++) {
      $in = [IO.File]::OpenRead((Join-Path $tmp ("p{0:D2}" -f $j)))
      try { $in.CopyTo($o) } finally { $in.Dispose() }
    }
  } finally { $o.Dispose() }
  for ($j = 1; $j -le $parts.Count; $j++) { Remove-Item (Join-Path $tmp ("p{0:D2}" -f $j)) -Force -ErrorAction SilentlyContinue }

  $size = (Get-Item $exe).Length
  if ($inst.size -and $size -ne [int64]$inst.size) { throw "الحجم النهائي غلط: $size مش $($inst.size)" }
  if ($inst.sha256) {
    $h = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
    if ($h -ne ([string]$inst.sha256).ToLower()) { throw "sha256 النهائي غلط — الملف مش سليم" }
  } elseif ($inst.md5) {
    $h = (Get-FileHash $exe -Algorithm MD5).Hash.ToLower()
    if ($h -ne ([string]$inst.md5).ToLower()) { throw "md5 النهائي غلط — الملف مش سليم" }
  } else { $h = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower() }

  Write-Host ""
  Write-Host "  ✔ اتجمع واتحقق: $([math]::Round($size/1MB,1)) ميجا · $h"
  Write-Host "  بيفتح الإنستولر… كمّل التثبيت عادي."
  Write-Host ""
  Start-Process -FilePath $exe
}
catch {
  Write-Host ""
  Write-Host "  ✖ فشل: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "  مفيش أي حاجة اتثبتت. جرّب تاني، ولو كرر نفس الرسالة ابعت الصورة دي."
  Write-Host ""
  throw
}
