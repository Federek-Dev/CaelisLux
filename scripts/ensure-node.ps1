[CmdletBinding()]
param(
  [switch]$EnsurePortable,
  [ValidateSet('x64','arm64')][string]$Architecture
)
$ErrorActionPreference = 'Stop'
$caelisRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$caelisVersion = '24.22.1'
if (-not $Architecture) {
  $caelisMachine = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
  if ($caelisMachine -eq 'ARM64') { $Architecture = 'arm64' }
  elseif ($caelisMachine -eq 'AMD64') { $Architecture = 'x64' }
  else { throw 'CaelisLux requires 64-bit Windows (x64 or ARM64).' }
}
$caelisHashes = @{
  x64 = 'd2046d28c2c3dcd211ac5145c0bf30e2047ef9dfb306693c8c6e2eccd8b95fa5'
  arm64 = 'a0c807319fede24c4a0d8f84564c82a619bd313b16b10c007c383c2609e99171'
}

function Get-CaelisNodeVersion([string]$Executable) {
  if (-not $Executable -or -not (Test-Path -LiteralPath $Executable -PathType Leaf)) { return $null }
  try {
    $caelisVersionText = & $Executable --version 2>$null
    if ($LASTEXITCODE -eq 0 -and $caelisVersionText -match '^v(\d+\.\d+\.\d+)$') { return [version]$Matches[1] }
  } catch {}
  return $null
}
function Test-CaelisNodeVersion([version]$Version) {
  if (-not $Version) { return $false }
  # Security-patched supported lines known at this release; odd/EOL lines are not used.
  return ($Version.Major -eq 22 -and $Version -ge [version]'22.23.4') -or
    ($Version.Major -eq 24 -and $Version -ge [version]'24.22.1') -or
    ($Version.Major -eq 26 -and $Version -ge [version]'26.12.1')
}
function Assert-CaelisRuntimeChild([string]$Child, [string]$RuntimeRoot) {
  $caelisFullChild = [IO.Path]::GetFullPath($Child)
  $caelisPrefix = [IO.Path]::GetFullPath($RuntimeRoot).TrimEnd('\') + '\'
  if (-not $caelisFullChild.StartsWith($caelisPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'Refusing an invalid runtime path.' }
}

try {
  $caelisRuntimeRoot = Join-Path $caelisRoot 'runtime'
  if ((Test-Path -LiteralPath $caelisRuntimeRoot) -and ((Get-Item -LiteralPath $caelisRuntimeRoot).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'The runtime folder must be a normal directory, not a link to another location.'
  }
  $caelisFolderName = "node-v$caelisVersion-win-$Architecture"
  $caelisTarget = Join-Path $caelisRuntimeRoot $caelisFolderName
  $caelisPortableNode = Join-Path $caelisTarget 'node.exe'
  $caelisNode = $null
  if (-not $EnsurePortable) {
    $caelisCandidates = @($caelisPortableNode, (Join-Path $caelisRuntimeRoot 'node.exe'))
    $caelisPathNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($caelisPathNode) { $caelisCandidates += $caelisPathNode.Source }
    foreach ($caelisBase in @($env:ProgramFiles, ${env:ProgramFiles(x86)})) {
      if ($caelisBase) { $caelisCandidates += Join-Path $caelisBase 'nodejs\node.exe' }
    }
    if ($env:LOCALAPPDATA) { $caelisCandidates += Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe' }
    if ($env:USERPROFILE) { $caelisCandidates += Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' }
    foreach ($caelisCandidate in ($caelisCandidates | Select-Object -Unique)) {
      if (Test-CaelisNodeVersion (Get-CaelisNodeVersion $caelisCandidate)) { $caelisNode = $caelisCandidate; break }
    }
  }
  if (-not $caelisNode) {
    if ((Get-CaelisNodeVersion $caelisPortableNode) -eq [version]$caelisVersion) { $caelisNode = $caelisPortableNode }
    else {
      if (Test-Path -LiteralPath $caelisTarget) { throw "The local Node folder is incomplete or damaged: $caelisTarget. Rename it and start CaelisLux again." }
      [Console]::Error.WriteLine("Setting up Node.js $caelisVersion ($Architecture) in this app's runtime folder. Internet access is needed once.")
      New-Item -ItemType Directory -Path $caelisRuntimeRoot -Force | Out-Null
      $caelisStage = Join-Path $caelisRuntimeRoot ('.install-' + [guid]::NewGuid().ToString('N'))
      Assert-CaelisRuntimeChild $caelisStage $caelisRuntimeRoot
      Assert-CaelisRuntimeChild $caelisTarget $caelisRuntimeRoot
      New-Item -ItemType Directory -Path $caelisStage | Out-Null
      try {
        $caelisZip = Join-Path $caelisStage 'node.zip'
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$caelisVersion/$caelisFolderName.zip" -OutFile $caelisZip -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $caelisZip -Algorithm SHA256).Hash.ToLowerInvariant() -ne $caelisHashes[$Architecture]) {
          throw 'Node download checksum did not match. Nothing from the download was executed. Try again or download Node from nodejs.org manually.'
        }
        Expand-Archive -LiteralPath $caelisZip -DestinationPath $caelisStage
        $caelisExtracted = Join-Path $caelisStage $caelisFolderName
        Assert-CaelisRuntimeChild $caelisExtracted $caelisRuntimeRoot
        if ((Get-CaelisNodeVersion (Join-Path $caelisExtracted 'node.exe')) -ne [version]$caelisVersion) { throw 'The verified Node runtime could not start on this computer.' }
        Move-Item -LiteralPath $caelisExtracted -Destination $caelisTarget
        $caelisNode = $caelisPortableNode
      } finally {
        Assert-CaelisRuntimeChild $caelisStage $caelisRuntimeRoot
        if (Test-Path -LiteralPath $caelisStage) { Remove-Item -LiteralPath $caelisStage -Recurse -Force }
      }
    }
  }
  Write-Output $caelisNode
} catch {
  [Console]::Error.WriteLine('CaelisLux could not prepare Node: ' + $_.Exception.Message)
  exit 1
}
