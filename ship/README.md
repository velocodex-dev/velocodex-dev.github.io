# Demo lokal ship-compiler Velocodex 0.3.0

Implementasi lokal desain `13-distribusi-compiler-wasm.md` (source-as-distribution).
**Demo lokal saja, tidak dipublikasikan.** Manifest bertanda tangan Ed25519
dengan kunci demo lokal (`keys/`, private tidak dipublikasikan/di-commit;
produksi: kunci pemilik rilis, public key terpin di halaman + host —
alur rotasinya di `KEY-ROTATION.md`, tanpa rahasia baru dibuat di sini).

## Artefak inti

| Artefak | Ukuran | SHA-256 (awal) | Keterangan |
|---|---:|---|---|
| `compiler.wasm` (seed) | 3.900.145 B (gzip 1.292.847 B) | `1707f7c4febed860…` | dibangun dari `selfhost/main.velo` target `wasm32` oleh compiler native di `velocodex-src`, ~2,9 dtk |
| `source-0.3.0.tar.gz` | 640.609 B | `d5275fa12e6ce289…` | 176 file `.velo` (`selfhost/` + `std/`), mentah 2.856.028 B, tar deterministik (mtime/uid/gid 0) + gzip-9 |
| `manifest.json` | ~6,3 KB | — | versi, `seedMin`, hash seed/arsip, hash+ukuran binary per target, `deltaChain` + `seedDeltaChain`, tanda tangan Ed25519 |
| `channels/{stable,nightly,commit}.json` | — | — | manifest per kanal bertanda tangan, isi beda nyata (lihat pipeline) + `index.json` |
| `index.html` | 25.492 B | — | halaman pencet-compile (pilih kanal/target, progress, verifikasi tanda tangan+hash fail-closed, rantai delta multi-lompat source+seed dari cache IndexedDB, unduh binary) |
| `wasi-shim.js` | 17.591 B | — | salinan identik dari `../browser-ide/wasi-shim.js` |
| `velo-wasi` (native linux_x64) | 163.840 B | `35729a792ff4e17f…` | host native program Velocodex (`host/*.velo`, build ~0,2 dtk) |
| `velo-wasi.exe` (windows_x64) | 164.864 B | `ce034191f1dd26f0…` | cross-compile host; struktur PE32+ AMD64 terverifikasi, belum dijalankan (paket uji `velo-wasi-win-test.7z` untuk mesin Windows pengguna) |
| `velo-wasi-arm64` (linux_arm64) | 188.416 B | `a2fd097a5621eae8…` | cross-compile host; ELF AArch64, `channels`+`verify` PASS via QEMU aarch64 |
| `velo-wasi.mjs` | — | — | host CLI Node + shim yang sama (fallback eksekusi wasm) |

Hash target di manifest diperoleh persis jalur pengguna: seed wasm
meng-compile source **dari arsip** via wasi-shim. Hasilnya byte-identik
dengan binary native yang sudah ada di `velocodex-src/selfhost/`:

| Target | Ukuran | SHA-256 (awal) | Compile oleh seed (VM, Node+shim) |
|---|---:|---|---:|
| windows_x64 | 3.577.801 B | `bc34b9e904592d69…` (= FIXPOINT.txt) | ~4,4–4,7 dtk |
| linux_x64 | 3.581.897 B | `896ec2662d1982a5…` | ~3,9–4,4 dtk |
| linux_arm64 | 4.552.649 B | `6ac836c4f7c8d4b8…` | ~4,5–4,8 dtk |
| wasm32 | 3.900.145 B | `1707f7c4febed860…` (= seed, fixpoint) | ~7,3–9,6 dtk |

Unduhan pertama pengguna = seed gzip ~1,29 MB + arsip 0,64 MB ≈ 1,93 MB;
kunjungan ulang = 0 (cache IndexedDB), versi baru = delta saja selama
seed masih sanggup meng-compile-nya.

## Host native `velo-wasi` (program Velocodex)

`host/velo-wasi.velo` + `host/crypto.velo` (SHA-512 + verifikasi Ed25519
murni Velocodex, field base 2^16, ~65 ms per manifest) +
`host/inflate.velo` (gzip/DEFLATE inflate + tar ustar murni, CRC32
diverifikasi). Tanpa startup Node untuk:

```sh
./velo-wasi channels                     # 3 kanal, tanda tangan diverifikasi native
./velo-wasi verify --channel commit      # tanda tangan + hash seed/arsip/rantai
./velo-wasi delta --channel stable --from-archive source-da039d1.tar.gz \
    --from-seed seed-da039d1.wasm --out-archive hasil.tar.gz --out-seed hasil.wasm
./velo-wasi build --channel stable --target linux_x64 --from-archive source-da039d1.tar.gz
./velo-wasi run -- --version
node build-host.mjs                      # bangun ulang host (linux_x64)
```

`build` native: verifikasi manifest/seed/arsip (atau rantai delta),
ekstrak source ke `.velo-wasi-tmp/<kanal>/`, lalu eksekusi compiler.wasm.
**Eksekusi wasm tetap butuh runtime**: host mencari wasmtime/wasmer di
PATH (`VELO_WASI_RUNTIME` untuk memaksa) dan bila tidak ada, fallback
jujur ke `velo-wasi.mjs` (Node+shim) untuk langkah compile saja —
verifikasi sebelum/sesudah tetap native, hash hasil wajib cocok manifest.
Jalur **wasmtime teruji 2026-12-28** dengan wasmtime resmi 52.0.1
(diunduh ke `~/workspace/tools/wasmtime/`, sha256 tarball
`d9ba28a44c5eef07…` cocok digest aset rilis GitHub): seed langsung
`build hello.velo -t linux_x64` → 4.096 B jalan; host
`build --target linux_x64` hash cocok manifest (langkah compile
2.347 ms vs ~3,9–4,4 dtk Node+shim) dan
`build --target windows_x64 --from-archive source-da039d1.tar.gz`
(rantai delta native + wasmtime) hash cocok manifest (2.165 ms);
`run -- --version` → `velocodex 0.3.0 (Alpha)`. Dua bug jalur runtime
ditemukan+diperbaiki saat pengujian ini: wasmtime meneruskan pemisah
`--` apa adanya ke guest (ditolak compiler) sehingga perintah wasmtime
kini tanpa `--` (wasmer tetap memakai `--`, belum teruji — wasmer tidak
terpasang), dan output guest target windows bernama `out.exe` (bukan
`out.bin`, yang berubah jadi `out.bin.exe` dan membuat host membaca
binary basi build sebelumnya; tertangkap fail-closed hash). Runtime
juga dipaksa `VELOCODEX_NO_CACHE=1` agar cache inkremental tmpDir tidak
menyajikan unit basi. Jalur **wasmer teruji 2026-12-28** dengan wasmer
resmi 7.6.0 (tarball linux-amd64 331.151.542 B, sha256 `82f7efcd…`
cocok digest aset rilis GitHub, di `~/workspace/tools/wasmer/`):
perintah `--dir` lama gagal (`cannot read selfhost/main.velo`), dan
tulis relatif guest jatuh ke overlay ephemeral yang dibuang; host kini
memakai volume ganda tmpDir→`/` (baca path relatif persis) +
tmpDir→`/work` (tulis absolut `/work/out.*`). Hasil: host
`build --target linux_x64` hash cocok manifest (2.577 ms),
`build --target windows_x64 --from-archive source-da039d1.tar.gz`
rantai delta + wasmer hash cocok (2.679 ms), `run -- --version` →
`velocodex 0.3.0 (Alpha)`.
Cross-compile host: `node build-host.mjs windows_x64|linux_arm64`
(output `velo-wasi.exe` 164.352 B PE32+ machine 0x8664 4 section /
`velo-wasi-arm64` 188.416 B ELF64 AArch64, struktur terverifikasi
parse header + `file`). Host ARM64 dijalankan via
`~/workspace/tools/qemu-root/usr/bin/qemu-aarch64-static`:
`channels` (3 kanal, tanda tangan OK) dan `verify --channel stable`
PASS, Ed25519 ~1,65–1,81 dtk/manifest di bawah emulasi (vs ~65 ms
native x64). Host windows_x64 belum dijalankan (tidak ada Windows/Wine
di VM). Catatan compiler: struct berisi array besar yang di-return
dari fungsi teramati rusak/segfault; tabel Huffman karena itu array datar.

## Delta berantai multi-lompat + delta binary seed

Rantai nyata antar-commit (`build-deltas.mjs`), source `.velo` berubah
di tiap lompat; seed tiap commit dibangun ulang compiler native dari
pohon commit itu (bukan seed historis):

| Lompat | Delta source | Delta seed (binary) |
|---|---:|---:|
| da039d1 → 1ac0f0b (13 file) | 65.820 B | 242.648 B |
| 1ac0f0b → 216b11f (2 file) | 26.354 B | 384 B |
| 216b11f → 0.3.0 (1 file) | 16.201 B | 73.246 B |
| **Total 3 lompat** | **108.375 B** (arsip penuh 640.609 B) | **316.278 B** (seed gzip 1.292.847 B) |

- Source: `delta.mjs` (`makeDelta`/`applyDelta`/`applyDeltaChain`/
  `planDeltaChain`); rencana dari hash arsip yang dimiliki pengguna,
  tanpa jalur = fallback arsip penuh. Tiap lompat fail-closed (hash asal
  + hash tar hasil; byte gzip bergantung kompresor, isi tar tidak).
- Seed: `bindelta.mjs` format VBD1 (indeks jendela 32 B stride 4, op
  copy/literal varint, gzip-9); apply fail-closed hash asal+hasil.
  Lompat terakhir 73.246 B = 5,7% seed gzip.
- Manifest stable/nightly memuat 3 lompat, kanal commit 2 lompat
  pertama; semua di dalam tanda tangan. Arsip/seed titik rantai:
  `source-<commit>.tar.gz`, `seed-<commit>.wasm`.
- **Halaman `index.html` memakai kedua rantai dari cache IndexedDB**
  (2026-12-28): memprobe titik awal rantai mana pun yang ada di cache,
  memilih total delta terkecil, menerapkan lompat berurutan fail-closed
  (hash file delta + meta vs entri manifest + hash hasil tiap lompat;
  source di level tar agar tidak bergantung byte gzip perantara, seed
  via applier VBD1 di halaman), dan gagal apa pun = fallback unduhan
  penuh terverifikasi. Cache hasil rakitan ulang diterima lewat hash
  tar (byte gzip CompressionStream ≠ gzip-9). `page-test.mjs` 4
  skenario PASS 15/15: rantai 3+3 lompat dari cache da039d1 tanpa
  unduhan penuh, tamper lompat tengah seed+source → fallback penuh,
  cache kosong, dan kunjungan ulang murni dari cache.

## Pipeline kanal nightly/commit (`pipeline.mjs`)

Kanal berisi beda nyata dari commit git lokal (tanpa jaringan):

```sh
node pipeline.mjs                        # nightly=HEAD, commit=6894111
node pipeline.mjs --channel commit --commit <rev>
node build-deltas.mjs                    # sesudah pipeline: rantai delta
```

Per kanal: arsip `.velo` dari `git archive <commit>`, seed dibangun
compiler native dari pohon commit itu, hash target dari seed
meng-compile source arsip (fixpoint wasm32 diperiksa), manifest
ditandatangani, `rollback` mencatat hash manifest kanal sebelumnya,
`index.json` diperbarui. Hasil saat ini:

| Kanal | Versi | Seed | Catatan |
|---|---|---|---|
| stable | `0.3.0` | `1707f7c4…` | rilis |
| nightly | `0.3.0-nightly.20261228+gfc85d58` | `1707f7c4…` (file sama) | HEAD = commit rilis, pohon identik stable — jujur, bukan dibeda-bedakan |
| commit | `commit-6894111` | `0512b07b…` (`compiler-commit-6894111.wasm`) | seed/arsip/hash target beda nyata dari stable |

## Rotasi kunci produksi (`KEY-ROTATION.md`, `rotate-key.mjs`)

Tanpa membuat/menyimpan rahasia baru: `--generate` sengaja ditolak,
kunci privat produksi dibuat pemilik rilis offline/HSM. Yang ada:
`keys/keyring.json` (publik saja: `active`/`next`/`retired`),
verifikasi keyring dual-sign masa transisi + penolakan kunci retired
(`sign.mjs`), pengumuman rotasi bertanda tangan kunci lama
(`--announce-template <spki-b64-publik>` / `--verify-announcement`),
dan audit konsistensi pin di keyring + halaman + host native
(`node rotate-key.mjs --check`, `--plan` untuk langkahnya).
Manifest produksi bertanda tangan kunci pemilik rilis sudah masuk (2026-12-28): kunci produksi `active` (fingerprint `02052123…723cfa`), demo lokal `retired` dan ditolak fail-closed.

## Cara jalan + verifikasi

```sh
node build.mjs          # bangun ulang seed + arsip + manifest (~25 dtk)
node pipeline.mjs       # kanal nightly/commit nyata (~55 dtk)
node build-deltas.mjs   # rantai delta + delta seed, tanda tangan ulang
node build-host.mjs     # host native velo-wasi (arg target: windows_x64|linux_arm64|wasm32)
node verify.mjs         # end-to-end: PASS 35, FAIL 0 (2026-12-28)
node test-ship.mjs      # host native/rantai/pipeline/rotasi/tamper: PASS 34, FAIL 0
node page-test.mjs      # logika halaman via HTTP + stub DOM, 4 skenario: PASS 15/15
CHROME_BIN=<chrome> node browser-test.mjs  # browser sungguhan via CDP: PASS 6/6
FIREFOX_BIN=<firefox> node firefox-test.mjs  # Firefox headless via Marionette: PASS 7/7
node rotate-key.mjs --check
python3 -m http.server 8000   # lalu buka http://localhost:8000/ (fetch tidak jalan di file://)
```

`verify.mjs` membuktikan: tanda tangan 4 manifest; hash seed/arsip;
seed meng-compile source dari arsip untuk 4 target, hash cocok manifest,
fixpoint wasm32 byte-identik; binary hasil meng-compile hello benar
(linux_x64 4.096 B, wasm32 252 B); rantai delta source+seed 3 lompat
byte-identik; kanal nightly/commit pipeline berisi beda + rollback;
tamper arsip/seed/manifest/delta/delta-seed/lompat-tengah/urutan-rantai
semuanya ditolak fail-closed.

## Sisa pekerjaan

1. **Kunci produksi SELESAI** — manifest bertanda tangan produksi,
   demo retired (2026-12-28).
2. **Pin runtime SELESAI** — `runtime-pins.json`: wasmtime 52.0.1 dan
   wasmer 7.6.0 teruji end-to-end, fallback Node+shim.
3. **Uji browser sungguhan** — Chrome for Testing 159.0.8154.112
   headless shell teruji 2026-12-28 (`browser-test.mjs` CDP, PASS 6/6)
   dan Firefox 162.0.2 resmi teruji 2026-12-28 (`firefox-test.mjs`
   Marionette, PASS 7/7; tarball sha256 cocok SHA256SUMS Mozilla):
   manifest, compile linux_x64 hash cocok, tombol unduh, reload compile
   kedua dari cache IndexedDB. Safari SKIP (keputusan pemilik
   2026-12-28): tidak diuji dan tidak diklaim.
4. **Host windows_x64 teruji di mesin pengguna** — paket
   `velo-wasi-win-test-v3.7z` PASS FAIL 0 2026-12-28 (channels/verify
   native, build windows_x64 hash cocok 2.476 ms, `--version` 0.3.0).
   Host linux_arm64 sudah dijalankan via QEMU (`channels`+`verify`
   PASS), hardware ARM64 asli SKIP kecuali CI GitHub ARM64 (keputusan pemilik 2026-12-28), tidak diklaim.

Checklist gerbang publikasi: `PUBLISH-CHECKLIST.md`.
