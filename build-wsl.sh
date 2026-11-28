#!/usr/bin/env bash
set -euo pipefail
version=$1; out=$2
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]]
vp install --frozen-lockfile --filter=@t3tools/web... --filter=t3... --filter=@t3tools/scripts...
node scripts/update-release-package-versions.ts "$version"
export APP_VERSION="$version"
vp run --filter @t3tools/web build
mkdir -p apps/server/dist/client
cp -a apps/web/dist/. apps/server/dist/client/
node scripts/apply-web-brand-assets.ts nightly apps/server/dist/client
node apps/server/scripts/cli.ts build-exe --verbose
cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target x86_64-unknown-linux-gnu
mkdir -p "$RUNNER_TEMP/cli-monitor/linux-x64" "$out"
cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor "$RUNNER_TEMP/cli-monitor/linux-x64/"
command -v patchelf >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y patchelf; }
node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$version" --resource-monitor-dir "$RUNNER_TEMP/cli-monitor" --output-dir "$out"
node scripts/smoke-cli-archive.ts --archive "$out/t3-$version-linux-x64.tar.gz" --expect-version "$version"
