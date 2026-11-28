[CmdletBinding()]
param([Parameter(Mandatory)][string]$Unpacked, [Parameter(Mandatory)][string]$Version, [Parameter(Mandatory)][string]$Output)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if ($Version -cnotmatch '^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$') { throw 'Unexpected release version' }
# Read-only: the no-secret enrollment step must have finished before the private key is used.
& (Join-Path $PSScriptRoot 'trust/Trust-FleetPublisher.ps1')
$payload = (Resolve-Path -LiteralPath $Unpacked).Path; $out = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $out) { throw 'Installer output must be fresh' }
$work = Join-Path $env:RUNNER_TEMP ('nsis-' + [guid]::NewGuid()); New-Item -ItemType Directory $work | Out-Null
$public = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $PSScriptRoot 'trust/ohmp-nightly.cer'))
$signer = $public.Thumbprint
$tool = Get-ChildItem -LiteralPath (Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin') -Directory | Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' } | Sort-Object { [version]$_.Name } -Descending | ForEach-Object { Join-Path $_.FullName 'x64/signtool.exe' } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (!$tool) { throw 'Windows SDK signtool required' }
function Assert-Signed([string]$file) {
    $s = Get-AuthenticodeSignature -LiteralPath $file
    if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -cne $signer -or !$s.TimeStamperCertificate) { throw "Not timestamped by expected Authenticode publisher: $file ($($s.Status))" }
}
try {
    if ((Get-Item -LiteralPath $payload).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or (Get-ChildItem -LiteralPath $payload -Force -Recurse -Attributes ReparsePoint | Select-Object -First 1)) { throw 'Reparse points not allowed in Windows payload' }
    $app = Join-Path $payload 'T3 Code OHMP.exe'; $omp = Join-Path $payload 'resources/ohmp/omp.exe'
    foreach ($p in @($app,$omp,(Join-Path $payload 'resources/app.asar'),(Join-Path $payload 'resources/server.asar'))) { if (!(Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing product artifact: $p" } }
    $password = ConvertTo-SecureString $env:FLEET_PASSWORD -AsPlainText -Force
    $pfx = Join-Path $work 'signer.pfx'; [IO.File]::WriteAllBytes($pfx,[Convert]::FromBase64String($env:FLEET_PFX)); $env:FLEET_PFX=$null; $env:FLEET_PASSWORD=$null
    $verify = Join-Path $PSScriptRoot 'package-tools/verify-feed.cjs'
    node $verify identity (Join-Path $payload 'resources/app-update.yml')
    $notices = [IO.Directory]::CreateDirectory((Join-Path $payload 'resources/ohmp/notices'))
    Get-ChildItem -LiteralPath (Join-Path $PSScriptRoot 'licenses') -File | Copy-Item -Destination $notices.FullName
    # Enforce the loose-file budget on what ships, including the bundled provider and license notices.
    $count = @(Get-ChildItem -LiteralPath $payload -Force -Recurse -File).Count
    if ($count -gt 80) { throw "Final Windows payload contains $count files; expected at most 80" }
    Write-Host 'Importing the pinned signing key into the disposable runner user store.'
    $key = Import-PfxCertificate -FilePath $pfx -Password $password -CertStoreLocation Cert:\CurrentUser\My; Remove-Item -LiteralPath $pfx -Force
    if (!$key.HasPrivateKey -or $key.Thumbprint -cne $signer) { throw 'Signing key does not match the pinned public certificate' }
    foreach ($p in $app,$omp) {
        Write-Host "Signing and verifying $([IO.Path]::GetFileName($p))."
        & $tool sign /q /sha1 $signer /fd SHA256 /tr http://timestamp.digicert.com /td SHA256 $p
        Assert-Signed $p
    }
    $manifest = @{name='t3-code-ohmp'; productName='T3 Code OHMP'; version=$Version; description='Independent T3 Code with native OHMP'; author='Zeb OHMP Nightly'; main='index.js'}
    $manifest | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $work 'package.json') -Encoding utf8NoBOM
    $cfg = @{
        appId='io.github.zebwithb.t3codeohmp'; productName='T3 Code OHMP'; executableName='T3 Code OHMP'
        electronVersion='44.10.1'; directories=@{output=$out;buildResources=(Join-Path $work 'resources')}
        artifactName='T3-Code-OHMP-${version}-x64.${ext}'; forceCodeSigning=$true; npmRebuild=$false
        publish=@(@{provider='github';owner='zebwithb';repo='t3code-ohmp';channel='nightly';releaseType='prerelease'})
        win=@{target='nsis';verifyUpdateCodeSignature=$true;signtoolOptions=@{
            certificateSha1=$signer;publisherName='CN=Zeb OHMP Nightly';signingHashAlgorithms=@('sha256');rfc3161TimeStampServer='http://timestamp.digicert.com'
        }}
        nsis=@{oneClick=$true;perMachine=$false;allowElevation=$false;deleteAppDataOnUninstall=$false}
    }
    $cfg | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $work 'builder.json') -Encoding utf8NoBOM
    # --projectDir is a fresh controller-authored project; no hooks or configurations are loaded from candidate source.
    $builder = Join-Path $PSScriptRoot 'package-tools/node_modules/electron-builder/cli.js'
    Push-Location -LiteralPath $work
    try { node $builder --win nsis --x64 --prepackaged $payload --projectDir $work --config (Join-Path $work 'builder.json') --publish never } finally { Pop-Location }
    $asset = Join-Path $out "T3-Code-OHMP-$Version-x64.exe"; Assert-Signed $asset
    foreach ($p in "$asset.blockmap",(Join-Path $out 'nightly.yml')) { if (!(Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing update asset: $p" } }
    node $verify release (Join-Path $out 'nightly.yml') $asset $Version
} finally {
    $env:FLEET_PFX=$null; $env:FLEET_PASSWORD=$null
    if ($key -and $key.Thumbprint -ceq $signer) { Remove-Item -LiteralPath "Cert:\CurrentUser\My\$signer" -DeleteKey -Force }
    if ($public) { $public.Dispose() }; Remove-Item -LiteralPath $work -Recurse -Force
}
