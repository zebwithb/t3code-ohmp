[CmdletBinding()]
param([string]$Certificate = (Join-Path $PSScriptRoot 'ohmp-nightly.cer'))
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or $env:GITHUB_REPOSITORY -cne 'zebwithb/t3code-ohmp' -or $env:GITHUB_REF -cne 'refs/heads/ohmp-control') {
    throw 'Fleet trust allowed only on a disposable GitHub-hosted Windows release runner.'
}
$pin = '4F204C4532A4A4A05D70106BB6E287343DF9EB261B18212C575AB048556662D0'
if ((Get-FileHash -LiteralPath $Certificate -Algorithm SHA256).Hash -cne $pin) { throw 'Not the pinned fleet certificate' }
$leaf = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $Certificate).Path)
try {
    $limits = $leaf.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' }
    $usage = $leaf.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.37' }
    if ($leaf.Subject -cne 'CN=Zeb OHMP Nightly' -or $leaf.Issuer -cne $leaf.Subject -or !$limits -or $limits.CertificateAuthority -or $usage.EnhancedKeyUsages.Count -ne 1 -or $usage.EnhancedKeyUsages[0].Value -ne '1.3.6.1.5.5.7.3.3') { throw 'Expected a dedicated end-entity code-signing certificate' }
    foreach ($name in 'Root','TrustedPublisher') {
        $store = [Security.Cryptography.X509Certificates.X509Store]::new($name, 'CurrentUser')
        try { $store.Open('ReadWrite'); $store.Add($leaf) } finally { $store.Close() }
    }
    Write-Output "Pinned fleet publisher $($leaf.Thumbprint), current Windows user only."
} finally { $leaf.Dispose() }
