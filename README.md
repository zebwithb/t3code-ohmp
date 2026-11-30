# T3 Code OHMP, Windows x64 nightly

Independent personal-fleet build of [T3 Code](https://github.com/pingdotgg/t3code) with [OHMP](https://github.com/can1357/oh-my-pi) native child cards. Not published or signed by T3 Tools Inc.

- `ohmp-control` (this branch) contains the release controller. Signing is restricted to this branch. Candidate pull requests never receive the signer.
- `ohmp-nightly` contains the patched T3 product source. `.ohmp-upstream-tag` records the published upstream nightly it incorporates.
- [Releases](https://github.com/zebwithb/t3code-ohmp/releases) is the fork's Windows nightly update feed. A Git merge, successful compile or unsigned artifact is not a released installer.

The channel checks for a published upstream nightly every four hours. It creates a source-sync PR, builds the candidate without signing credentials, and signs on an isolated runner restricted to this repository's admin-controlled `ohmp-control` branch. A different disposable Windows machine must install version A, operate the normal desktop Update UI to reach B, and verify retained history, native child cards and child-scoped Stop before promotion. After bootstrap, A is downloaded from the last public fork release, not rebuilt.

Product merges retain the fork's workflow definitions; new upstream application code and other source changes merge normally. The release controller never executes the product checkout while holding the signer or a writable token. A changed sync branch or merge conflict stops the channel rather than forcing a merge.

For the first release, `bootstrap.json` pins the installer A source. If A needs a product repair, that pin must be a single commit on the original base, with no workflow or upstream-marker edits. The controller merges the same fix into B, fast-forwards only its previously computed sync head, and reconstructs that exact merge before promotion. Later updates use the proven product history normally.

The planner checks an existing PR against its live Git ref before pushing a fast-forward; GitHub's PR metadata can lag the push. At promotion, both the PR and the live ref must match the exact tested commit. Approval requests for inherited CI, mobile, web or relay workflows do not satisfy or block the fork's signed Windows check. No preview deployment is needed.

The Windows package omits pre-generated V8 bytecode, matching the upstream Windows release. Its unsigned build still runs the native-load and extracted-server checks. The signer rejects a final payload over 80 loose files, including OHMP and its license notices.

A merge conflict, wrong publisher, changed baseline digest, failed updater or failed child check leaves the last published feed alone. Re-run **Actions → Windows OHMP nightly** after resolving the cause. The release includes the source commit, the provider patch set digest and a link to the exact proof run.

The channel releases when the product source or the provider patch set (`provider/*.patch` and `provider/build.ps1`, hashed with Git's LF line endings) differs from the newest published release. A provider-only change ships as the next revision of the same upstream build, through the same signed Update proof. A release whose notes record no provider digest counts as a different patch set.

## First install and everyday updates

1. Open [fork releases](https://github.com/zebwithb/t3code-ohmp/releases), not GitHub's “Latest” shortcut. This is a prerelease-only channel. If there is no published release, there is nothing to install. Do not use an unsigned build or a CI artifact instead.
2. On the newest **T3 Code OHMP** release, follow the signed Update proof link and select `T3-Code-OHMP-<version>-x64.exe` under **Assets**. Do not run it on a PC that has not approved this publisher. A Windows trust warning is a stop condition, not a prompt to bypass.
3. Once approved and installed, launch **T3 Code OHMP**. Use its normal **Update** button for subsequent releases. The official **T3 Code** application continues to use its own feed.

The fork starts with a separate `%USERPROFILE%\.t3-ohmp` profile. Updates preserve history **within that profile**. The initial installation does not import existing `%USERPROFILE%\.t3` history. Do not point two running applications at the same home. This Windows installer does not update an Ubuntu service or enroll another PC.

On a fresh fork profile, bundled OHMP is available to both model discovery and thread launch without configuring a provider. Its install path is not written on an unrelated settings save. Explicit provider paths, disabled instances, project overrides and managed policy keep their normal precedence.

**Trust scope:** the private fleet certificate is trusted only inside disposable Windows CI. Do not install a root on a workstation as part of this workflow. The official T3 desktop uses a different publisher and feed. It is never overwritten. Enabling the fork on a real PC requires a separate publisher decision and a one-time fork installation; only subsequent upgrades use its normal Update button.

Each disposable Windows VM enrolls the pinned public code-signing leaf in `LocalMachine\Root` to avoid interactive current-user root consent. `TrustedPublisher` and the signing job’s private key stay scoped to its runner user. Enrollment has a two-minute limit and no signing credentials. The update proof uses a separate, one-day localhost TLS leaf and removes it from the VM's machine store when the mirror closes. Neither operation runs on user machines.

The Update test starts the installed desktop without PowerShell 7's inherited `PSModulePath`. Otherwise Windows PowerShell 5.1 can fail to load `Get-AuthenticodeSignature` before it checks a single byte. Both installers must still have a valid signature, the exact pinned signer and a timestamp on the independent runner.

The Update proof owns a fresh temporary install. The relaunched desktop can outlive the process that clicked Update. Teardown stops only processes whose executable is inside that install and waits for Windows to release its files. A persistent lock fails the job. `result.json` records `pass` only after the temporary workspace is gone; an earlier functional pass alone does not publish an installer.

The provider build script pins the [OHMP source](https://github.com/can1357/oh-my-pi/tree/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac), native addon and Bun distribution. Its patch series is under `provider/`. [Bun source and relinking instructions](https://github.com/oven-sh/bun/blob/38afee6c84fcf48c0edb2466aa4b27d287a59c30/LICENSE.md) and the bundled native notices are also included under `resources/ohmp/notices` in the installer.
