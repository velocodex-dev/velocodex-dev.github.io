# Velocodex Example Cards (live playground)

Interactive code cards on this site compile and run real Velocodex in the
visitor's browser. No server, no install.

## How it works

- `assets/velo-playground.css` + `assets/velo-playground.js` — the card
  component and a pure-JavaScript WASI Preview 1 shim (in-memory filesystem).
- `assets/compiler-wasm.js` — the Velocodex 0.3.0 compiler itself (3.7 MiB,
  standard library embedded), gzip-compressed then base64-encoded so this
  repo stays text-only and the asset itself is about 1.7 MiB (about
  1.2 MiB on the wire). It is loaded **lazily** and shared by every card
  on the page: preparation starts when a card nears the viewport (or on
  hover/focus intent), and every card shows a slim progress bar with a
  real percentage while the payload streams in, so the first Run is not
  the wait — on slow connections especially. Cards far below the fold
  cost nothing until approached. After the first compile, the module is cached in
  IndexedDB keyed by the compiler's sha256, so repeat visits skip the
  download entirely and Run is instant. Browsers without
  `DecompressionStream` get a clear error instead of a hang; IndexedDB
  failures fall back silently to downloading.
- Run compiles the card's code to `wasm32` and executes it in the page.
  Cross-compile builds a native binary (`windows_x64`, `linux_x64`,
  `linux_arm64`, or `wasm32`) and downloads it.

Pages using cards must include, with the right relative path:

```html
<link rel="stylesheet" href="assets/velo-playground.css">
<script src="assets/velo-playground.js" defer></script>
<!-- from docs/: ../assets/... -->
```

## Add a card

```html
<div class="velo-card" data-title="hello.velo">
  <script type="text/plain">
println("hello, velocity")
  </script>
</div>
```

- `data-title` is the label in the card header.
- Indentation of the block is dedented automatically; keep the code indented
  to match the surrounding HTML.
- Multiple cards per page are independent; the compiler loads once.
- Only `std:` imports work (the standard library is embedded). Tasks,
  threads, and networking panic with a named message on wasm — keep card
  examples to single-threaded code.

## Update the compiler

Build a newer compiler, then regenerate the gzip+base64 asset and update
the matching `COMPILER_SHA256` and `PAYLOAD_BYTES` (decoded size of
`compiler-wasm.js`, the progress bar's denominator) constants in
`assets/velo-playground.js`:

```sh
velocodex build selfhost/main.velo -t wasm32 -o /tmp/compiler.wasm
python3 - <<'PY'
import base64, gzip, hashlib
data = open('/tmp/compiler.wasm','rb').read()
sha = hashlib.sha256(data).hexdigest()
b64 = base64.b64encode(gzip.compress(data, 9, mtime=0)).decode()
chunks = [b64[i:i+100000] for i in range(0, len(b64), 100000)]
lines = ['/* Velocodex compiler.wasm (%s bytes, sha256 %s),' % (f'{len(data):,}', sha),
         '   gzip-compressed then base64-encoded so the site repo stays text-only',
         '   and the first download stays small. Loaded lazily by velo-playground.js;',
         '   see PLAYGROUND-README.md to update. */',
         'window.__VELO_COMPILER_SHA256 = "%s";' % sha,
         'window.__VELO_COMPILER_GZIP_B64 = [']
lines += ['  "%s",' % c for c in chunks]
lines.append('].join("");')
open('assets/compiler-wasm.js','w').write('\n'.join(lines) + '\n')
import os
print('set COMPILER_SHA256 in assets/velo-playground.js to', sha)
print('set PAYLOAD_BYTES in assets/velo-playground.js to',
      os.path.getsize('assets/compiler-wasm.js'))
PY
```

(with a current native compiler; the embedded standard library travels with
it, nothing else to change.) Bump any cache-busting query string on the
playground assets if your host caches aggressively.
