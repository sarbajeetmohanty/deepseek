# Draws the Earthpuls launcher icon (from public/favicon.svg) at every density.
Add-Type -AssemblyName System.Drawing
$sizes = @{ "mdpi" = 48; "hdpi" = 72; "xhdpi" = 96; "xxhdpi" = 144; "xxxhdpi" = 192 }
foreach ($d in $sizes.Keys) {
  $n = $sizes[$d]
  $bmp = New-Object System.Drawing.Bitmap $n, $n
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.Clear([System.Drawing.Color]::Transparent)
  # white disc background
  $g.FillEllipse([System.Drawing.Brushes]::White, 0, 0, $n - 1, $n - 1)
  # logo drawn in a 512 box, scaled to 78 % of the icon and centred
  $k = ($n * 0.78) / 512.0
  $o = ($n - 512 * $k) / 2.0
  $g.TranslateTransform([single]$o, [single]$o)
  $g.ScaleTransform([single]$k, [single]$k)
  $teal = [System.Drawing.Color]::FromArgb(255, 13, 148, 136)
  $green = [System.Drawing.Color]::FromArgb(255, 16, 185, 129)
  $rect = New-Object System.Drawing.RectangleF 0, 0, 512, 512
  $grad = New-Object System.Drawing.Drawing2D.LinearGradientBrush $rect, $teal, $green, 45.0
  $faint = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(77, 13, 148, 136)), 12
  $g.DrawEllipse($faint, 141, 26, 230, 460)
  $g.DrawEllipse($faint, 26, 166, 460, 180)
  $ring = New-Object System.Drawing.Pen $grad, 24
  $g.DrawEllipse($ring, 26, 26, 460, 460)
  $pulse = New-Object System.Drawing.Pen $grad, 32
  $pulse.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pulse.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pulse.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
  $pts = @(
    (New-Object System.Drawing.PointF 80, 256), (New-Object System.Drawing.PointF 190, 256),
    (New-Object System.Drawing.PointF 215, 360), (New-Object System.Drawing.PointF 245, 100),
    (New-Object System.Drawing.PointF 275, 310), (New-Object System.Drawing.PointF 295, 256),
    (New-Object System.Drawing.PointF 432, 256))
  $g.DrawLines($pulse, [System.Drawing.PointF[]]$pts)
  $plus = New-Object System.Drawing.Pen $green, 36
  $plus.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $plus.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($plus, 330, 160, 390, 160)
  $g.DrawLine($plus, 360, 130, 360, 190)
  $g.Dispose()
  $dir = Join-Path $PSScriptRoot "res\mipmap-$d"
  New-Item -ItemType Directory -Force $dir | Out-Null
  $bmp.Save((Join-Path $dir "ic_launcher.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}
"icons done"
