#!/usr/bin/env bash
# Rebuilds public/engine from open-svpflow. The result is checked in, so this is only for updating it.
# Needs git, rustup, and wasm-bindgen-cli 0.2.130 (cargo install wasm-bindgen-cli --version 0.2.130 --locked).
set -euo pipefail
commit=badc0de43f58be9468edc98631fef612edfbab27
toolchain=nightly-2026-07-10
root=$(cd "$(dirname "$0")/.." && pwd)
work=${ENGINE_WORK:-$root/node_modules/.engine}
bindgen=${WASM_BINDGEN:-wasm-bindgen}

rustup toolchain install "$toolchain" --profile minimal -c rust-src -t wasm32-unknown-unknown --no-self-update
if [ ! -d "$work" ]; then
  git clone https://github.com/Z1xus/open-svpflow "$work"
  git -C "$work" checkout --detach "$commit"
  git -C "$work" apply --ignore-whitespace "$root/scripts/wasm-threads.patch"
fi

cd "$work"
# a cargo that is not rustup's own would ignore the toolchain, so the pinned one goes first
PATH="$(dirname "$(rustup which --toolchain "$toolchain" cargo | tr '\\' '/' | sed -E 's|^([A-Za-z]):|/\1|')"):$PATH"
export PATH RUSTUP_TOOLCHAIN=$toolchain CARGO_UNSTABLE_BUILD_STD=panic_abort,std
# wasm-bindgen reads the enabled features from a section that stripping removes
export CARGO_PROFILE_RELEASE_STRIP=none
export RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals,+simd128 -C link-arg=--shared-memory -C link-arg=--max-memory=1073741824 -C link-arg=--import-memory -C link-arg=--export=__heap_base -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base"
cargo build --release --locked -p svpflow-wasm --lib --target wasm32-unknown-unknown
out=$root/public/engine
"$bindgen" target/wasm32-unknown-unknown/release/svpflow_wasm.wasm --target web --out-dir "$out"
cd "$root"
npx --yes --package binaryen wasm-opt "$out/svpflow_wasm_bg.wasm" -o "$out/svpflow_wasm_bg.wasm" -O4 --strip-debug --strip-producers \
  --enable-simd --enable-threads --enable-bulk-memory --enable-mutable-globals --enable-nontrapping-float-to-int \
  --enable-sign-ext --enable-reference-types --enable-multivalue
cp "$work"/crates/svpflow-wasm/{webgpu.js,smooth.wgsl} "$work/LICENSE" "$out/"
