[CmdletBinding()]
param([Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$target = [IO.Path]::GetFullPath($Output)
$pin = 'b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac'
$root = Join-Path ([IO.Path]::GetTempPath()) ('ohmp-provider-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
function Get-Verified([string]$url, [string]$path, [string]$integrity) {
    Invoke-WebRequest -Uri $url -OutFile $path
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA512).Hash
    if ([Convert]::ToBase64String([Convert]::FromHexString($hash)) -cne $integrity) { throw "Pinned package integrity mismatch: $url" }
}
try {
    if (Test-Path -LiteralPath $target) { throw 'Refusing to replace a provider artifact' }
    $bunPkg = Join-Path $root 'bun.tgz'; $addonPkg = Join-Path $root 'native.tgz'
    Get-Verified 'https://registry.npmjs.org/@oven/bun-windows-x64/-/bun-windows-x64-1.4.4.tgz' $bunPkg 'a3LNctBVO8PjePsFZfwDleF2JXYf2BfQ1u/PLRnBDLnC2Riml+4+LgJpKj4xRGhB92KweGyQI5PXaTkP9qypMQ=='
    Get-Verified 'https://registry.npmjs.org/@oh-my-pi/pi-natives-win32-x64/-/pi-natives-win32-x64-19.2.1.tgz' $addonPkg 'Hl++Alk0PBssv4uMrdYHgHLwMXJqlUIUXUwXQWGI+qLiRAsYMSFGoU2lsSWDCgN+0kOCVaFB4c5Zz9ysRIbMuw=='
    $tools = New-Item -ItemType Directory -Path (Join-Path $root 'tools')
    tar -xf $bunPkg -C $tools.FullName package/bin/bun.exe
    $env:PATH = (Join-Path $tools.FullName 'package/bin') + [IO.Path]::PathSeparator + $env:PATH
    if ((bun --version).Trim() -cne '1.4.4') { throw 'Wrong Bun runtime' }
    $src = Join-Path $root 'omp'; git init -q $src; git -C $src config core.autocrlf false
    git -C $src fetch -q --depth=1 https://github.com/can1357/oh-my-pi.git $pin
    git -C $src checkout -q --detach FETCH_HEAD
    if ((git -C $src rev-parse HEAD).Trim() -cne $pin) { throw 'Wrong OHMP source revision' }
    $patches = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.patch' -File | Sort-Object Name)
    if ($patches.Count -ne 7) { throw 'Unexpected provider patch series' }
    foreach ($p in $patches) { git -C $src apply --whitespace=nowarn $p.FullName }
    $name = 'pi_natives.win32-x64-baseline.node'; $member = @(tar -tf $addonPkg | Where-Object { $_ -cmatch ('^package/(?:native/)?' + [regex]::Escape($name) + '$') })
    if ($member.Count -ne 1) { throw 'Pinned npm package lacks the expected baseline native addon' }
    tar -xf $addonPkg -C $tools.FullName $member[0]
    $addon = Join-Path $tools.FullName $member[0]
    if ((Get-FileHash $addon).Hash -ne '34D8C680EFEE2A7B3C76FE53A07862F1FBC4305914D1B7169C5794468E2AFF0D') { throw 'Wrong embedded native addon' }
    Push-Location -LiteralPath $src
    try {
        bun install --frozen-lockfile --ignore-scripts
        Copy-Item -LiteralPath $addon -Destination (Join-Path $src "packages/natives/native/$name")
        bun run ci:release:build-binaries --targets win32-x64
    } finally { Pop-Location }
    $exe = Join-Path $src 'packages/coding-agent/binaries/omp-windows-x64.exe'
    node (Join-Path $PSScriptRoot '../qa/ohmp-wire.test.mjs') $exe
    node (Join-Path $PSScriptRoot '../qa/check-ancestry.mjs') $exe
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
    Copy-Item -LiteralPath $exe -Destination $target
} finally { Remove-Item -LiteralPath $root -Recurse -Force }
