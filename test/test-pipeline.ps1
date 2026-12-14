# Offline regression entry point. Does not read credentials or send requests.
param([switch]$Samples)
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    node tools/build.js --check
    if ($LASTEXITCODE -ne 0) { throw 'Rebuild with node tools/build.js first.' }
    node --test 'test/*.test.js'
    if ($LASTEXITCODE -ne 0) { throw 'Tests failed.' }
} finally {
    Pop-Location
}
