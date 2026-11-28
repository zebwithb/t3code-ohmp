# T3 Code OHMP, Windows x64 nightly

Independent personal-fleet build of [T3 Code](https://github.com/pingdotgg/t3code) with [OHMP](https://github.com/can1357/oh-my-pi) native child cards. Not published or signed by T3 Tools Inc.

- `ohmp-control` (this branch) contains the release controller. Signing is restricted to this branch. Candidate pull requests never receive the signer.
- `ohmp-nightly` contains the patched T3 product source. `.ohmp-upstream-tag` records the published upstream nightly it incorporates.
- [Releases](https://github.com/zebwithb/t3code-ohmp/releases) is the fork's Windows nightly update feed. A Git merge, successful compile or unsigned artifact is not a released installer.

The channel checks for a published upstream nightly every four hours. It creates a source-sync PR, builds the candidate without signing credentials, and signs on an isolated runner restricted to this repository's admin-controlled `ohmp-control` branch. A different disposable Windows machine must install version A, operate the normal desktop Update UI to reach B, and verify retained history, native child cards and child-scoped Stop before promotion. After bootstrap, A is downloaded from the last public fork release, not rebuilt.

Product merges retain the fork's workflow definitions; new upstream application code and other source changes merge normally. The release controller never executes the product checkout while holding the signer or a writable token. A changed sync branch or merge conflict stops the channel rather than forcing a merge.

A merge conflict, wrong publisher, changed baseline digest, failed updater or failed child check leaves the last published feed alone. Re-run **Actions → Windows OHMP nightly** after resolving the cause. The release includes the source commit and a link to the exact proof run.

**Trust scope:** the private fleet certificate is trusted only inside disposable Windows CI. Do not install a root on a workstation as part of this workflow. The official T3 desktop uses a different publisher and feed. It is never overwritten. Enabling the fork on a real PC requires a separate publisher decision and a one-time fork installation; only subsequent upgrades use its normal Update button.

The provider build script pins the [OHMP source](https://github.com/can1357/oh-my-pi/tree/b55cd1bb664d8ab46ddc77f2a34eb47555dbf1ac), native addon and Bun distribution. Its patch series is under `provider/`. [Bun source and relinking instructions](https://github.com/oven-sh/bun/blob/38afee6c84fcf48c0edb2466aa4b27d287a59c30/LICENSE.md) and the bundled native notices are also included under `resources/ohmp/notices` in the installer.
