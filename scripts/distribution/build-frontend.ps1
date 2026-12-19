param([string]$Stage = 'stage-release-20261017-f')
$ErrorActionPreference = 'Stop'
$Workspace = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
& python.exe (Join-Path $PSScriptRoot 'verify_stage.py') (Join-Path $Workspace "distribution/$Stage")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Push-Location (Join-Path $Workspace 'genie3d-app')
try {
    & npm.cmd run build
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
