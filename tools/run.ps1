# Runs one of the programs with the Node version that belongs to CaelisLux:
#   run.ps1 app/main.mjs --open
# The .cmd files in the main folder use it. Everything after the file name goes to the program.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = & (Join-Path $root 'scripts\ensure-node.ps1') | Select-Object -Last 1
if (-not $node -or -not (Test-Path -LiteralPath $node)) { exit 1 }
Set-Location -LiteralPath $root
& $node @args
exit $LASTEXITCODE
