param([switch]$StopOnly)

$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"

. ([IO.Path]::Combine($PSScriptRoot, 'scripts', 'shared', 'windows-shell.ps1'))

$ProjectDir = $PSScriptRoot
$ExeName = "pyxis-ad-astra.exe"
$SourceExe = Join-Path $ProjectDir "src-tauri\target\release\$ExeName"

Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  Pyxis ad Astra Build Script" -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path -LiteralPath (Join-Path $ProjectDir "package.json") -PathType Leaf)) {
    Write-Host "[ERROR] package.json not found." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $ProjectDir "src-tauri\Cargo.toml") -PathType Leaf)) {
    Write-Host "[ERROR] src-tauri\Cargo.toml not found." -ForegroundColor Red
    exit 1
}

# An empty list is normal. An enumeration failure must abort the build.
function Get-PyxisBuildProcess {
    Get-Process | Where-Object ProcessName -eq ([System.IO.Path]::GetFileNameWithoutExtension($ExeName))
}

Write-Host "[1/4] Forcing desktop, CLI and MCP processes to exit..." -ForegroundColor Yellow
$Running = @(Get-PyxisBuildProcess)
if ($Running.Count) {
    # Attempt every instance before reporting individual failures.
    Stop-Process -InputObject $Running -Force -ErrorAction Continue -ErrorVariable StopErrors
    if ($StopErrors) {
        throw "Failed to stop all $ExeName processes."
    }
    Wait-Process -InputObject $Running -Timeout 10
}
$Remaining = @(Get-PyxisBuildProcess)
if ($Remaining.Count) {
    throw "$ExeName is still running (PID $($Remaining.Id -join ', '))."
}
Write-Host "  [OK] No running $ExeName processes." -ForegroundColor Green
if ($StopOnly) { return }

Write-Host ""
$DistDir = Join-Path $ProjectDir "dist"
if (Test-Path -LiteralPath $DistDir) {
    Write-Host "[2/4] Cleaning frontend output..." -ForegroundColor Yellow
    Remove-Item -LiteralPath $DistDir -Recurse -Force
}

Write-Host "[3/4] Building Tauri executable without installer bundle..." -ForegroundColor Yellow
npm.cmd --prefix $ProjectDir run tauri -- build --no-bundle
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] Tauri build failed." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $SourceExe -PathType Leaf)) {
    throw "Missing release executable $SourceExe."
}

Write-Host ""
Write-Host "[4/4] Done. No installer package was generated and no release copy was created." -ForegroundColor Yellow
Write-Host "  [OK] $SourceExe" -ForegroundColor Green

Write-Host ""
Write-Host "============================================" -ForegroundColor Cyan
Write-Host "  Build complete!" -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
