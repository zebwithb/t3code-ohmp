[CmdletBinding()]
param([Parameter(Mandatory)][string]$Source, [Parameter(Mandatory)][string]$Resources)
$ErrorActionPreference = 'Stop'; $PSNativeCommandUseErrorActionPreference = $true
$asar = (Resolve-Path -LiteralPath (Join-Path $Resources 'server.asar')).Path
if (Test-Path -LiteralPath (Join-Path $Resources 'server-compile-cache')) { throw 'Windows releases do not ship a prepared server cache' }
# The pack-time no-cache switch also defers the upstream sidecar self-check.
# Run that exact check here, on the unsigned payload and never on the signing runner.
$prior = $env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE
Push-Location -LiteralPath (Join-Path $Source 'scripts')
try {
    $env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE = 'false'
    @'
import * as NodeServices from '@effect/platform-node/NodeServices';
import * as Effect from 'effect/Effect';
import { verifyPackagedBundleIsSelfContained } from './build-desktop-artifact.ts';
await Effect.runPromise(verifyPackagedBundleIsSelfContained({ asarPath: process.argv[2], verbose: true }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)));
'@ | node --input-type=module - $asar
} finally { $env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE = $prior; Pop-Location }
