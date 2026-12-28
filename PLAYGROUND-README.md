# Velocodex Example Cards (live playground)

Interactive code cards on this site compile and run real Velocodex in the
visitor's browser. No server, no install.

## How it works

- `assets/velo-playground.css` + `assets/velo-playground.js` — the card
  component and a pure-JavaScript WASI Preview 1 shim (in-memory filesystem).
- `ship/compiler.wasm` — the ONE shared Velocodex 0.3.0 compiler
  (3.7 MiB, standard library embedded): the playground and the ship
  page use the exact same seed, there is no second payload. It is
  loaded **lazily** and shared by every card on the page: preparation
  starts when a card nears the viewport (or on hover/focus intent),
  and every card shows a slim progress bar with a real percentage
  while it streams in, so the first Run is not the wait — on slow
  connections especially. Cards far below the fold cost nothing until
  approached. Downloaded bytes are verified against the pinned
  sha256 before compiling. After the first compile, the module is
  cached in IndexedDB keyed by that sha256, so repeat visits skip
  the download entirely and Run is instant. IndexedDB failures fall
  back silently to downloading.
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

There is exactly one compiler on this site: `ship/compiler.wasm`, the
seed the ship page compiles releases with. To update it, replace that
file through the ship release flow (signed manifest, channels, deltas),
then update `COMPILER_SHA256` and `PAYLOAD_BYTES` in
`assets/velo-playground.js` to the new seed's sha256 and size. The
playground verifies the downloaded bytes against the pinned hash, so
a stale pin fails closed instead of running the wrong compiler.
