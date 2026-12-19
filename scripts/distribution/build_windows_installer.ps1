<#
.SYNOPSIS
    Stage a fresh, weight-free Windows payload and build the tiny NSIS installer.
.DESCRIPTION
    1. Stages genie3d_api, manifests, distribution scripts, vendor code, and
       embedded Python 3.14 into distribution/<StageName> via stage.py.
    2. Seals and verifies the stage with verify_stage.py.
    3. Builds the Tauri NSIS installer with VITE_GENIE_AUTO_SETUP=1 using
       src-tauri/tauri.windows-installer.conf.json.
    4. Copies the resulting .exe to output/releases/windows/ and writes
       output/releases/windows/SHA256SUMS.txt.
#>
param(
    [string]$StageName = 'stage-windows-alpha',
    [string]$Config = 'src-tauri/tauri.windows-installer.conf.json',
    [string]$OutDir = 'output/releases/windows'
)

$ErrorActionPreference = 'Stop'

$ProtectedStages = @('stage-release-20261017-f', 'qualification-20261017-a')
if ([string]::IsNullOrWhiteSpace($StageName) -or $StageName -match '[\\/]' -or $ProtectedStages -contains $StageName) {
    throw "Invalid or protected StageName '$StageName'. Refusing to touch protected stages."
}

$Workspace = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$VenvPython = Join-Path $Workspace 'venv\Scripts\python.exe'
$PythonExe = if (Test-Path $VenvPython) { $VenvPython } else { 'python.exe' }

$StageDir = Join-Path $Workspace "distribution\$StageName"
$ReleaseDir = Join-Path $Workspace $OutDir
$AppDir = Join-Path $Workspace 'genie3d-app'
$NsisDir = Join-Path $AppDir 'src-tauri\target\release\bundle\nsis'

Write-Host "[win-installer] Using Python: $PythonExe"
Write-Host "[win-installer] Stage directory: $StageDir"

if (Test-Path $StageDir) {
    Write-Host "[win-installer] Removing prior temporary stage: $StageDir"
    Remove-Item -Recurse -Force $StageDir
}

& $PythonExe (Join-Path $PSScriptRoot 'stage.py') --output $StageDir
if ($LASTEXITCODE -ne 0) {
    throw "stage.py failed with exit code $LASTEXITCODE"
}

& $PythonExe (Join-Path $PSScriptRoot 'verify_stage.py') $StageDir
if ($LASTEXITCODE -ne 0) {
    throw "verify_stage.py failed with exit code $LASTEXITCODE"
}

$PrevAutoSetup = $env:VITE_GENIE_AUTO_SETUP
$env:VITE_GENIE_AUTO_SETUP = '1'
Push-Location $AppDir
try {
    Write-Host "[win-installer] Building Tauri NSIS installer ($Config)..."
    & npx.cmd --no-install tauri build --bundles nsis --config $Config
    if ($LASTEXITCODE -ne 0) {
        throw "tauri build failed with exit code $LASTEXITCODE"
    }
} finally {
    Pop-Location
    if ($null -eq $PrevAutoSetup) {
        Remove-Item Env:VITE_GENIE_AUTO_SETUP -ErrorAction SilentlyContinue
    } else {
        $env:VITE_GENIE_AUTO_SETUP = $PrevAutoSetup
    }
}

if (-not (Test-Path $NsisDir)) {
    throw "NSIS bundle directory not found: $NsisDir"
}

$InstallerExe = Get-ChildItem -Path $NsisDir -Filter '*.exe' |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1

if (-not $InstallerExe) {
    throw "No .exe installer found in $NsisDir"
}

New-Item -ItemType Directory -Force -Path $ReleaseDir | Out-Null
$DestExe = Join-Path $ReleaseDir $InstallerExe.Name
Copy-Item -Path $InstallerExe.FullName -Destination $DestExe -Force

$Hash = (Get-FileHash -Path $DestExe -Algorithm SHA256).Hash.ToLowerInvariant()
$SumsPath = Join-Path $ReleaseDir 'SHA256SUMS.txt'
[System.IO.File]::WriteAllText($SumsPath, "$Hash  $($InstallerExe.Name)`n", [System.Text.UTF8Encoding]::new($false))

$SizeBytes = (Get-Item $DestExe).Length
$SizeMB = [Math]::Round($SizeBytes / 1MB, 2)
Write-Host "[win-installer] Built: $DestExe ($SizeBytes bytes / $SizeMB MB)"
Write-Host "[win-installer] SHA256: $Hash"
Write-Host "[win-installer] Checksums: $SumsPath"
