# 生成占位 PWA 图标（仅需在 Windows 下运行一次，产物已提交至 public/）
# 用法（Windows PowerShell 5.1）：powershell -ExecutionPolicy Bypass -File scripts/make-icons.ps1

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent $PSScriptRoot
$publicDir = Join-Path $repoRoot 'public'
if (-not (Test-Path $publicDir)) {
  New-Item -ItemType Directory -Path $publicDir | Out-Null
}

function New-PwaIcon {
  param(
    [Parameter(Mandatory = $true)][int]$Size,
    [Parameter(Mandatory = $true)][string]$OutFile,
    [switch]$Maskable
  )

  $bmp = New-Object System.Drawing.Bitmap($Size, $Size)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality

    # 纯色护眼米黄底
    $bgColor = [System.Drawing.ColorTranslator]::FromHtml('#f4ecd8')
    $fgColor = [System.Drawing.ColorTranslator]::FromHtml('#5b4636')
    $accentColor = [System.Drawing.ColorTranslator]::FromHtml('#d8c7a6')

    $g.Clear($bgColor)

    # 非 maskable 图标加一圈柔和书页边框；maskable 图标四周留足安全区
    if (-not $Maskable) {
      $pad = [float]($Size * 0.08)
      $penWidth = [Math]::Max(2.0, [float]($Size * 0.025))
      $pen = New-Object System.Drawing.Pen($accentColor, $penWidth)
      try {
        $g.DrawRectangle($pen, $pad, $pad, $Size - $pad * 2, $Size - $pad * 2)
      } finally {
        $pen.Dispose()
      }
    } else {
      # maskable 安全区（内 64%）绘制柔和圆底突出中心图形
      $margin = [float]($Size * 0.18)
      $circleBrush = New-Object System.Drawing.SolidBrush([System.Drawing.ColorTranslator]::FromHtml('#eadcc0'))
      try {
        $g.FillEllipse($circleBrush, $margin, $margin, $Size - $margin * 2, $Size - $margin * 2)
      } finally {
        $circleBrush.Dispose()
      }
    }

    # 居中绘制「读」字
    $fontRatio = if ($Maskable) { 0.36 } else { 0.48 }
    $fontSize = [float]($Size * $fontRatio)
    $font = New-Object System.Drawing.Font('Microsoft YaHei', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
    $brush = New-Object System.Drawing.SolidBrush($fgColor)
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = [System.Drawing.StringAlignment]::Center
    $sf.LineAlignment = [System.Drawing.StringAlignment]::Center

    try {
      $rect = New-Object System.Drawing.RectangleF(0, 0, $Size, $Size)
      $g.DrawString('读', $font, $brush, $rect, $sf)
    } finally {
      $sf.Dispose()
      $brush.Dispose()
      $font.Dispose()
    }

    $bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
    Write-Host "Generated $OutFile (${Size}x${Size})"
  } finally {
    $g.Dispose()
    $bmp.Dispose()
  }
}

New-PwaIcon -Size 192 -OutFile (Join-Path $publicDir 'pwa-192x192.png')
New-PwaIcon -Size 512 -OutFile (Join-Path $publicDir 'pwa-512x512.png')
New-PwaIcon -Size 512 -OutFile (Join-Path $publicDir 'pwa-512x512-maskable.png') -Maskable
New-PwaIcon -Size 180 -OutFile (Join-Path $publicDir 'apple-touch-icon.png')
