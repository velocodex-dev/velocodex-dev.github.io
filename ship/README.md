# Velocodex — One Click. Your Compiler.

**100% self-hosting. No C. No LLVM. No other language. No other toolchain.
Just Velocodex, built with Velocodex.**

This is the new way to ship a compiler: instead of waiting for a prebuilt
binary for your platform, you download a small `compiler.wasm` seed plus the
compressed Velocodex source, and the compiler for your exact target is built
on your own machine — in the browser, or locally with the `velo-wasi` host.

Open the [ship page](https://velocodex.runs-on.dev/ship/), pick a channel
(`stable`, `nightly`, or `commit`) and a target (Windows x64, Linux x64,
Linux ARM64, or wasm32), and press **Compile**. A few seconds later you get a
verified native compiler binary, ready to download.

## Why this way

- **Small first download.** The 0.4.0 seed is about 3.68 MB gzipped and the
  compressed source archive is 681,703 B — roughly 2.06 MB total.
- **Repeat visits download nothing.** Verified artifacts are cached in the
  browser (IndexedDB), keyed by hash.
- **Updates arrive as deltas.** When a newer release is available, only the
  changed bytes travel — multi-hop delta chains for both the seed and the
  source — instead of a full re-download.
- **Every platform, one click.** The same seed builds Windows, Linux, ARM64,
  and wasm32 compilers. The wasm32 result is byte-identical to the seed
  itself: the compiler rebuilds itself exactly (fixpoint).
- **Verified, fail-closed.** Each channel manifest is signed with the release
  owner's production Ed25519 key, pinned in the page and the host. The
  signature, every artifact hash, every delta hop, and the finished binary's
  hash are all checked against the manifest. Any mismatch stops the build and
  no binary is offered.

## What's in this folder

| File | What it is |
|---|---|
| `index.html` | The one-click compile page |
| `wasi-shim.js` | Dependency-free WASI Preview 1 shim used by the page |
| `compiler.wasm` | The stable seed compiler (12,302,012 B) |
| `source-0.4.0.tar.gz` | Compressed Velocodex source (991,441 B, 181 files) |
| `channels/` | Signed manifests for `stable`, `nightly`, and `commit` |
| `manifest.json` | The stable channel manifest |
| `keys/` | Public keyring (production key active) |
| `velo-wasi`, `velo-wasi.exe`, `velo-wasi-arm64` | Native local host for Linux x64, Windows x64, and Linux ARM64 |
| `velo-wasi.mjs` | Node fallback host using the same shim |
| `runtime-pins.json` | Tested wasmtime/wasmer versions for local execution |
| `delta-*.tar.gz`, `seed-delta-*.vbd.gz` | Delta-chain hops for small updates |

## Local host

Prefer the terminal? The native `velo-wasi` host does the same verified
build locally:

```sh
./velo-wasi channels
./velo-wasi verify --channel stable
./velo-wasi build --channel stable --target linux_x64
./velo-wasi run -- --version
```

Verification is native; executing `compiler.wasm` uses wasmtime or wasmer
when available, with an honest Node fallback for the compile step only.

## Honest notes

Velocodex 0.4.0 is an Alpha. The ship page is tested in Chrome and Firefox;
Safari is not claimed. Linux ARM64 is verified through GitHub CI and QEMU.
