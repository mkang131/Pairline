$ErrorActionPreference = 'Stop'
$folder = Join-Path $PSScriptRoot 'host'
$node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 22) {
    throw 'Pairline requires Node.js 22 or later.'
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$launcher = Join-Path $folder 'pairline.exe'
& $compiler /nologo /target:exe "/out:$launcher" (Join-Path $folder 'launcher.cs')
if ($LASTEXITCODE -ne 0) { throw 'Failed to build the Pairline launcher.' }
[IO.File]::WriteAllText((Join-Path $folder 'node-path.txt'), $node)
$manifest = Join-Path $folder 'manifest.json'
$key = 'HKCU:\Software\Google\Chrome\NativeMessagingHosts\com.pairline.codex'
New-Item -Path $key -Force | Out-Null
Set-Item -LiteralPath $key -Value $manifest
Write-Host "Pairline registered. Load this folder in chrome://extensions/ as an unpacked extension:"
Write-Host (Join-Path $PSScriptRoot 'extension')
