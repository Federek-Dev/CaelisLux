# Makes the setup files. App and server are separate releases, each with a version of its own in package.json:
#   app      releases\<version>\CaelisLux-<version>-Setup-x64.exe ("Build installer.cmd")
#   server   releases\server-<version>\CaelisLux-<version>-Server-Setup.sh, for Linux and Proxmox ("Build server.cmd")
#   both     one after the other, with the tests only once
# The first time on a PC, it downloads the build tools and Electron (about 280 MB).
# electron-builder.yml says what goes into the app. The version comes from package.json.
param([ValidateSet('app', 'server', 'both')][string]$What = 'app')
$ErrorActionPreference = 'Stop'
$forApp = $What -ne 'server'
$forServer = $What -ne 'app'
$root = Split-Path -Parent $PSScriptRoot
$pnpm = 'pnpm@11.25.0'

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text ==" -ForegroundColor Cyan }
function Invoke-Pnpm([string[]]$Arguments, [string]$Problem) {
  # npx fetches pnpm once and keeps it, so nothing has to be installed.
  & $script:node $script:npx '--yes' '--prefer-offline' $pnpm @Arguments
  if ($LASTEXITCODE -ne 0) { throw $Problem }
}

try {
  # The complete Node with npx. Its node.exe also goes into the app.
  $node = & (Join-Path $root 'scripts\ensure-node.ps1') -EnsurePortable -Architecture x64 | Select-Object -Last 1
  if (-not $node -or -not (Test-Path -LiteralPath $node)) { throw 'Node.js could not be set up (see the message above).' }
  $folder = Split-Path -Parent $node
  $npx = Join-Path $folder 'node_modules\npm\bin\npx-cli.js'
  $env:Path = "$folder;$env:Path"
  $env:npm_config_update_notifier = 'false'
  Set-Location -LiteralPath $root

  $version = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
  if ($version -notmatch '^\d+\.\d+\.\d+(-pre\.\d+(\.\d+)?)?$') { throw "The version in package.json is ""$version"". Use three numbers, for example 1.2.0, or 1.2.0-pre.1 for a pre-release." }
  $name = "CaelisLux-$version-Setup-x64.exe"
  $output = Join-Path $root 'artifacts\desktop'
  if (Test-Path -LiteralPath $output) { Remove-Item -LiteralPath $output -Recurse -Force }

  # An app without the public key could never update itself. And a version that is out never changes.
  if ($forApp) { & $node 'tools\signing.mjs' check; if ($LASTEXITCODE -ne 0) { throw 'No setup file was made.' } }
  if ($forServer) { & $node 'tools\linux\build.mjs' check; if ($LASTEXITCODE -ne 0) { throw 'No setup file was made.' } }

  Write-Step 'Tor'
  # For private chats. A new version is only taken when the signature of the Tor developers fits.
  & $node 'scripts\get-tor.mjs' --out (Join-Path $root 'runtime\tor') --if-missing
  if ($LASTEXITCODE -ne 0) { throw 'Tor could not be set up (see above).' }

  Write-Step 'Push to talk'
  & (Join-Path $PSScriptRoot 'push-to-talk\build.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'The program for push to talk could not be made (see above).' }

  Write-Step 'Build tools'
  Invoke-Pnpm @('install', '--frozen-lockfile', '--ignore-scripts', '--prefer-offline') 'The build tools could not be installed (see above).'
  # The tests of the interface need Electron itself. This unpacks it, unless it's there already.
  & $node 'node_modules\electron\install.js'
  if ($LASTEXITCODE -ne 0) { throw 'Electron could not be set up (see above).' }

  Write-Step 'Tests'
  # Only a few at the same time. When a game needs most of the processor, too many tests wait for it, and then they fail for no reason.
  $few = [Math]::Max(2, [Math]::Floor([Environment]::ProcessorCount / 4))
  & $node --test --test-force-exit "--test-concurrency=$few" --test-reporter=dot 'test/*.test.mjs'
  if ($LASTEXITCODE -ne 0) { throw 'Some tests failed, so no setup file was made. "Run tests.cmd" shows which ones.' }

  if ($forApp) {
    Write-Step "CaelisLux $version"
    Invoke-Pnpm @('exec', 'electron-builder', '--win', 'nsis', '--x64', '--publish', 'never') 'Making the setup file failed (see above).'
    $built = Join-Path $output $name
    if (-not (Test-Path -LiteralPath $built)) { throw "The setup file is missing: $built" }

    $releases = Join-Path $root "releases\$version"
    New-Item -ItemType Directory -Force -Path $releases | Out-Null
    # A signature from before doesn't fit the new file.
    $list = Join-Path $releases 'updates.json'
    if (Test-Path -LiteralPath $list) { Remove-Item -LiteralPath $list -Force }
    Copy-Item -LiteralPath $built -Destination $releases -Force
    Remove-Item -LiteralPath $output -Recurse -Force # about 500 MB that is no longer needed
    Write-Host "Done. The setup file for Windows: releases\$version\$name" -ForegroundColor Green
  }
  if ($forServer) {
    Write-Step 'Server for Linux'
    & $node 'tools\linux\build.mjs'
    if ($LASTEXITCODE -ne 0) { throw 'The setup file for Linux could not be made (see above).' }
  }
  Write-Host ''
  Write-Host 'Before you put it on GitHub, sign it with "Sign the update.cmd".'
  exit 0
} catch {
  Write-Host ''
  Write-Host $_.Exception.Message -ForegroundColor Red
  exit 1
}
