# Velocodex Example Cards (live playground)

Interactive code cards on this site compile and run real Velocodex in the
visitor's browser. No server, no install.

## How it works

- `assets/velo-playground.css` + `assets/velo-playground.js` — the card
  component and a pure-JavaScript WASI Preview 1 shim (in-memory filesystem).
- `assets/compiler-wasm.js` — the Velocodex compiler itself (3.0 MiB,
  standard library embedded), base64-encoded so this repo stays text-only.
  It is loaded **lazily**: only when a visitor first presses Run or
  Cross-compile, then shared by every card on the page. Reading a page
  never downloads it. Serve it with gzip/brotli if you can (about
  1.5 MiB gzipped).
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

Build a newer compiler, then regenerate the base64 asset:

```sh
velocodex build selfhost/main.velo -t wasm32 -o /tmp/compiler.wasm
python3 - <<'PY'
import base64
data = open('/tmp/compiler.wasm','rb').read()
b64 = base64.b64encode(data).decode()
chunks = [b64[i:i+100000] for i in range(0, len(b64), 100000)]
lines = ['window.__VELO_COMPILER_WASM_B64 = [']
lines += ['  "%s",' % c for c in chunks]
lines.append('].join("");')
open('assets/compiler-wasm.js','w').write('\n'.join(lines) + '\n')
PY
```

(with a current native compiler; the embedded standard library travels with
it, nothing else to change.) Bump any cache-busting query string on the
playground assets if your host caches aggressively.
