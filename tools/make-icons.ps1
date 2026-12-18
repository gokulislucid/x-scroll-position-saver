# Generates the PNG toolbar icons (16/32/48/128) used by manifest.json.
# Requires Windows PowerShell (System.Drawing).  Run from the project root:
#   powershell -ExecutionPolicy Bypass -File .\tools\make-icons.ps1

Add-Type -AssemblyName System.Drawing

$out = Join-Path $PSScriptRoot '..\icons'
New-Item -ItemType Directory -Force -Path $out | Out-Null

function New-Icon {
  param([int]$Size, [string]$Path)

  $bmp = [System.Drawing.Bitmap]::new($Size, $Size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  # Rounded square background
  $r = [Math]::Max(2, [Math]::Round($Size * 0.22))
  $d = $r * 2
  $gp = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $gp.AddArc(0, 0, $d, $d, 180, 90)
  $gp.AddArc($Size - $d, 0, $d, $d, 270, 90)
  $gp.AddArc($Size - $d, $Size - $d, $d, $d, 0, 90)
  $gp.AddArc(0, $Size - $d, $d, $d, 90, 90)
  $gp.CloseFigure()

  $c1 = [System.Drawing.Color]::FromArgb(255, 29, 155, 240)
  $c2 = [System.Drawing.Color]::FromArgb(255, 10, 95, 190)
  $brush = [System.Drawing.Drawing2D.LinearGradientBrush]::new(
    [System.Drawing.Point]::new(0, 0),
    [System.Drawing.Point]::new($Size, $Size), $c1, $c2)
  $g.FillPath($brush, $gp)

  # Downward chevron
  $penW = [Math]::Max(1.4, $Size * 0.12)
  $pen = [System.Drawing.Pen]::new([System.Drawing.Color]::White, [single]$penW)
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round

  $cx = $Size / 2.0
  $cy = ($Size / 2.0) - ($Size * 0.02)
  $w = $Size * 0.20
  $h = $Size * 0.15

  $pts = [System.Drawing.PointF[]]@(
    [System.Drawing.PointF]::new([single]($cx - $w), [single]($cy - $h)),
    [System.Drawing.PointF]::new([single]$cx,        [single]($cy + $h)),
    [System.Drawing.PointF]::new([single]($cx + $w), [single]($cy - $h))
  )
  $g.DrawLines($pen, $pts)

  $g.Dispose()
  $bmp.Save($Path, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()

  # Clean up GDI+ objects
  $pen.Dispose(); $brush.Dispose(); $gp.Dispose()
}

foreach ($s in 16, 32, 48, 128) {
  New-Icon -Size $s -Path (Join-Path $out "icon$s.png")
  Write-Host "wrote icons/icon$s.png"
}
