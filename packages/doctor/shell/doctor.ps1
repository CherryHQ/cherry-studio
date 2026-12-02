$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Base = if ($env:CHERRY_DOCTOR_BASE_URL) { $env:CHERRY_DOCTOR_BASE_URL } else { 'https://cdn.cherry-ai.com/doctor' }
$Arch = switch ($env:PROCESSOR_ARCHITECTURE) {
  'ARM64' { 'arm64' }
  default { 'x64' }
}

$Asset = "cherry-doctor-win32-$Arch.zip"
$Work = Join-Path $env:TEMP ("cherry-doctor-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Work -Force | Out-Null

try {
  Invoke-WebRequest -UseBasicParsing -Uri "$Base/manifest.json" -OutFile (Join-Path $Work 'manifest.json')
  $Manifest = Get-Content -Raw (Join-Path $Work 'manifest.json') | ConvertFrom-Json
  $Expected = $Manifest.files.$Asset
  if (-not $Expected) {
    throw "The doctor manifest does not list $Asset"
  }

  $Archive = Join-Path $Work $Asset
  Invoke-WebRequest -UseBasicParsing -Uri "$Base/$Asset" -OutFile $Archive
  $Actual = (Get-FileHash -Algorithm SHA256 -Path $Archive).Hash.ToLowerInvariant()
  if ($Actual -ne $Expected.ToLowerInvariant()) {
    throw "Checksum mismatch for $Asset"
  }

  Expand-Archive -Path $Archive -DestinationPath $Work -Force
  & (Join-Path $Work 'bun.exe') (Join-Path $Work 'doctor.mjs') @args
  exit $LASTEXITCODE
} finally {
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}
