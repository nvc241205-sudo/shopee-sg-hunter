param(
  [switch]$IncludeTeamPreset
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$verJson = Get-Content (Join-Path $root 'version.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = $verJson.version
$distRoot = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $distRoot | Out-Null
$stageParent = Join-Path $env:TEMP ("ShopeeSGHunter-Build-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$stageDir = Join-Path $stageParent 'ShopeeSGHunter-Portable'
$zipSuffix = if ($IncludeTeamPreset) { "-Team" } else { "" }
$zipPath = Join-Path $distRoot ("ShopeeSGHunter-Portable{0}-v{1}.zip" -f $zipSuffix, $ver)

# 1. Always recompile latest ShopeeSGHunter.exe first
& (Join-Path $PSScriptRoot 'build-launcher.ps1')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 2. Clean isolated staging directory (never collides with an open dist\ShopeeSGHunter-Portable window!)
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'runtime') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'server') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $stageDir 'data') | Out-Null

# 3. Copy standalone launcher + bundled portable Node.js runtime (zero prerequisites for end users!)
Copy-Item -Force (Join-Path $root 'ShopeeSGHunter.exe') $stageDir
$nodePath = (Get-Command node -ErrorAction Stop).Source
Copy-Item -Force $nodePath (Join-Path $stageDir 'runtime\node.exe')

# 4. Copy clean application code & metadata (ZERO personal data/DB/cookies!)
foreach ($file in @('version.json', 'updater-config.json', 'Chay-Web-Local.bat', 'start-server.bat', 'HUONG-DAN-TEAM.md')) {
  $src = Join-Path $root $file
  if (Test-Path $src) { Copy-Item -Force $src $stageDir }
}
if ($IncludeTeamPreset) {
  $presetFile = Join-Path $root 'team-preset.json'
  if (Test-Path $presetFile) {
    Copy-Item -Force $presetFile $stageDir
    Write-Output 'INCLUDED_TEAM_PRESET: team-preset.json (tu dong nap API Muse khi may khac mo App)'
  } else {
    Write-Warning 'Khong tim thay team-preset.json - hay bam "Xuat goi cau hinh Team" trong tab Cai dat & API truoc.'
  }
}
Copy-Item -Force (Join-Path $root 'server\package.json') (Join-Path $stageDir 'server\package.json')
Copy-Item -Recurse -Force (Join-Path $root 'server\src') (Join-Path $stageDir 'server\src')
if (Test-Path (Join-Path $root 'extension')) {
  Copy-Item -Recurse -Force (Join-Path $root 'extension') (Join-Path $stageDir 'extension')
}

# 5. Create clean Quick-Start README for recipients
$readme = @"
============================================================
  SHOPEE SG HUNTER (Desktop App — Tự Động Cập Nhật)
============================================================

CÁCH DÙNG (KHÔNG CẦN CÀI NODE.JS HAY GIT):
1. Giải nén toàn bộ thư mục này ra ổ D:\ hoặc Desktop.
2. Nháy đúp chuột vào file:  ShopeeSGHunter.exe
   - Mỗi lần mở / khởi động lại App, tool tự kiểm tra bản mới trên GitHub.
   - Nếu có bản mới, App tự tải và cập nhật trong vài giây.
   - Toàn bộ Cookie, API Key và dữ liệu riêng nằm trong thư mục data\ sẽ
     được giữ nguyên 100%, không bao giờ bị mất khi cập nhật!
"@
[System.IO.File]::WriteAllText((Join-Path $stageDir 'HUONG-DAN-NHANH.txt'), $readme, [System.Text.UTF8Encoding]::new($false))

# 6. Compress Portable ZIP ready to share, then clean temp stage
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
Compress-Archive -Path $stageDir -DestinationPath $zipPath -CompressionLevel Optimal
Remove-Item -Recurse -Force $stageParent -ErrorAction SilentlyContinue

$zInfo = Get-Item $zipPath
Write-Output ("PORTABLE_BUILD_OK: {0} ({1:N1} MB)" -f $zInfo.FullName, ($zInfo.Length / 1MB))
