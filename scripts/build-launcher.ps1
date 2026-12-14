$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$launcherDir = Join-Path $root 'app-launcher'
$icoPath = Join-Path $launcherDir 'app.ico'
$csPath = Join-Path $launcherDir 'ShopeeSGHunter.cs'
$outExe = Join-Path $root 'ShopeeSGHunter.exe'

Add-Type -AssemblyName System.Drawing

# Generate a clean 256x256 PNG-in-ICO Product UI Blue "SG" icon
$bmp = New-Object System.Drawing.Bitmap(256, 256)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
$g.Clear([System.Drawing.Color]::Transparent)

# Rounded square background (#2563EB)
$rect = New-Object System.Drawing.Rectangle(12, 12, 232, 232)
$radius = 48
$path = New-Object System.Drawing.Drawing2D.GraphicsPath
$path.AddArc($rect.X, $rect.Y, $radius, $radius, 180, 90)
$path.AddArc($rect.Right - $radius, $rect.Y, $radius, $radius, 270, 90)
$path.AddArc($rect.Right - $radius, $rect.Bottom - $radius, $radius, $radius, 0, 90)
$path.AddArc($rect.X, $rect.Bottom - $radius, $radius, $radius, 90, 90)
$path.CloseFigure()

$brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  $rect,
  [System.Drawing.Color]::FromArgb(37, 99, 235),
  [System.Drawing.Color]::FromArgb(29, 78, 216),
  45.0
)
$g.FillPath($brush, $path)

# Bold "SG" letters
$font = New-Object System.Drawing.Font('Segoe UI', 92, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$sf = New-Object System.Drawing.StringFormat
$sf.Alignment = [System.Drawing.StringAlignment]::Center
$sf.LineAlignment = [System.Drawing.StringAlignment]::Center
$g.DrawString('SG', $font, [System.Drawing.Brushes]::White, (New-Object System.Drawing.RectangleF(12, 18, 232, 224)), $sf)

# Subtle spark dot in top-right corner (#FACC15)
$sparkBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(250, 204, 21))
$g.FillEllipse($sparkBrush, 188, 34, 28, 28)

$pngMs = New-Object System.IO.MemoryStream
$bmp.Save($pngMs, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $pngMs.ToArray()
$g.Dispose(); $bmp.Dispose(); $brush.Dispose(); $sparkBrush.Dispose(); $font.Dispose(); $path.Dispose(); $pngMs.Dispose()

# Write standard ICO header + single 256x256 PNG entry (supported by Windows Vista/10/11 & csc.exe)
$icoMs = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($icoMs)
$bw.Write([UInt16]0)        # Reserved
$bw.Write([UInt16]1)        # Type: ICO
$bw.Write([UInt16]1)        # Count: 1
$bw.Write([Byte]0)          # Width: 0 = 256
$bw.Write([Byte]0)          # Height: 0 = 256
$bw.Write([Byte]0)          # Color count
$bw.Write([Byte]0)          # Reserved
$bw.Write([UInt16]1)        # Color planes
$bw.Write([UInt16]32)       # Bits per pixel
$bw.Write([UInt32]$pngBytes.Length)
$bw.Write([UInt32]22)       # Offset = 6 + 16
$bw.Write($pngBytes)
$bw.Flush()
[System.IO.File]::WriteAllBytes($icoPath, $icoMs.ToArray())
$bw.Dispose(); $icoMs.Dispose()

$csc = Get-ChildItem 'C:\Windows\Microsoft.NET\Framework64' -Filter 'csc.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
if (-not $csc) { throw 'Không tìm thấy csc.exe (.NET Framework compiler).' }

& $csc /nologo /target:winexe /optimize+ "/win32icon:$icoPath" "/out:$outExe" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll $csPath
if ($LASTEXITCODE -ne 0) { throw "Biên dịch ShopeeSGHunter.exe thất bại (exit $LASTEXITCODE)" }

$fi = Get-Item $outExe
Write-Output ("BUILD_LAUNCHER_OK: {0} ({1:N0} bytes)" -f $fi.FullName, $fi.Length)
