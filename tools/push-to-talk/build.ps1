# Makes runtime\push-to-talk\push-to-talk.exe from the source beside this file, with the C# compiler that is a part of Windows.
# Nothing is downloaded. It does nothing when the program is newer than its source.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$source = Join-Path $PSScriptRoot 'push-to-talk.cs'
$folder = Join-Path $root 'runtime\push-to-talk'
$program = Join-Path $folder 'push-to-talk.exe'
if ((Test-Path -LiteralPath $program) -and (Get-Item -LiteralPath $program).LastWriteTimeUtc -gt (Get-Item -LiteralPath $source).LastWriteTimeUtc) { exit 0 }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $compiler)) { Write-Host 'The C# compiler of Windows (.NET Framework 4) is missing.' -ForegroundColor Red; exit 1 }
New-Item -ItemType Directory -Force -Path $folder | Out-Null
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /warnaserror+ "/out:$program" $source
if ($LASTEXITCODE -ne 0) { exit 1 }
Write-Host "Made $program"
