# Genera le icone PNG della web app (stesso disegno dell'icona Android vettoriale).
Add-Type -AssemblyName System.Drawing
$out = Join-Path (Split-Path $PSScriptRoot -Parent) 'public\icons'
function Draw-Icon([int]$size, [string]$file, [double]$inset) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $rect = New-Object System.Drawing.Rectangle 0, 0, $size, $size
  $bg = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, ([System.Drawing.ColorTranslator]::FromHtml('#0EA5E9')), ([System.Drawing.ColorTranslator]::FromHtml('#15803D')), 90
  $g.FillRectangle($bg, $rect)
  # viewport 108x108; "inset" riduce il disegno (icone maskable)
  $k = $size / 108 * $inset; $o = $size * (1 - $inset) / 2
  function P([double[]]$xy) { $pts = @(); for ($i = 0; $i -lt $xy.Length; $i += 2) { $pts += New-Object System.Drawing.PointF ([float]($o + $xy[$i] * $k)), ([float]($o + $xy[$i+1] * $k)) }; ,$pts }
  $w = [System.Drawing.Color]::White
  $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(71, $w))), (P @(18,80, 40,50, 50,62, 66,40, 90,80)))
  $g.FillPolygon((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(140, $w))), (P @(66,40, 72,48.5, 68,47, 64,50, 60,48)))
  $wb = New-Object System.Drawing.SolidBrush $w
  $g.FillPolygon($wb, (P @(48,24, 59,40, 37,40)))
  $g.FillPolygon($wb, (P @(48,33, 63,53, 33,53)))
  $g.FillPolygon($wb, (P @(48,45, 67,68, 29,68)))
  $g.FillPolygon($wb, (P @(45,68, 51,68, 51,79, 45,79)))
  $pen = New-Object System.Drawing.Pen ([System.Drawing.ColorTranslator]::FromHtml('#7DD3FC')), ([float](3 * $k))
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  $b = P @(58,84, 66,78, 70,74, 78,72)
  $g.DrawBezier($pen, $b[0], $b[1], $b[2], $b[3])
  $bmp.Save((Join-Path $out $file), [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
Draw-Icon 180 'apple-touch-icon.png' 1.25
Draw-Icon 192 'icon-192.png' 1.25
Draw-Icon 512 'icon-512.png' 1.25
Draw-Icon 512 'icon-maskable-512.png' 1.0
Draw-Icon 64 'favicon.png' 1.25
