[CmdletBinding()]
param([Parameter(Mandatory)][string]$Source,[Parameter(Mandatory)][string]$Version,[Parameter(Mandatory)][string]$UpstreamTag,[Parameter(Mandatory)][string]$Output,[Parameter(Mandatory)][string]$Omp,[Parameter(Mandatory)][string]$WslRuntime)
$ErrorActionPreference='Stop'; $PSNativeCommandUseErrorActionPreference=$true
if ($Version -notmatch '^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$' -or (Get-Content -Raw -LiteralPath (Join-Path $Source '.ohmp-upstream-tag')).Trim() -cne $UpstreamTag) { throw 'Wrong product source or version' }
if (Test-Path -LiteralPath $Output) { throw 'Refusing to replace an existing product directory' }
$ompPath=(Resolve-Path -LiteralPath $Omp).Path; $wsl=(Resolve-Path -LiteralPath $WslRuntime).Path
$env:T3CODE_DESKTOP_UPDATE_REPOSITORY='zebwithb/t3code-ohmp'; $env:T3CODE_DESKTOP_MOCK_UPDATES='false'; $env:T3CODE_DESKTOP_SIGNED='false'
Push-Location -LiteralPath $Source
try {
    vp install --frozen-lockfile --filter=@t3tools/desktop... --filter=@t3tools/web... --filter=t3... --filter=@t3tools/scripts...
    cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target x86_64-pc-windows-msvc
    $env:T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR='true'
    node scripts/update-release-package-versions.ts $Version
    # A native Windows packaging host would add loose V8 bytecode that upstream's cross-build does not ship.
    $prior=$env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE
    try {
        $env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE='true'
        node scripts/build-desktop-artifact.ts --platform win --arch x64 --target dir --build-version $Version --output-dir $Output --wsl-runtime $wsl
    } finally { $env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE=$prior }
} finally { Pop-Location }
$resources=Join-Path $Output 'win-unpacked/resources'
foreach ($p in 'app.asar','server.asar','wsl-runtime.tar.gz','wsl-runtime.tar.gz.sha256') { if (!(Test-Path (Join-Path $resources $p) -PathType Leaf)) { throw "Missing release resource: $p" } }
& (Join-Path $PSScriptRoot 'package-tools/Test-WindowsSidecar.ps1') -Source $Source -Resources $resources
$bundle=[IO.Directory]::CreateDirectory((Join-Path $resources 'ohmp')); Copy-Item -LiteralPath $ompPath -Destination (Join-Path $bundle.FullName 'omp.exe')
# electron-builder's directory-only target does not promise to write installer update metadata.
@'
provider: github
owner: zebwithb
repo: t3code-ohmp
channel: nightly
releaseType: prerelease
updaterCacheDirName: t3-code-ohmp-updater
publisherName:
  - CN=Zeb OHMP Nightly
'@ | Set-Content -LiteralPath (Join-Path $resources 'app-update.yml') -Encoding utf8NoBOM
