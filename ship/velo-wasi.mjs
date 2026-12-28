#!/usr/bin/env node
// velo-wasi — host lokal ship-compiler tanpa browser.
// Memakai seed compiler.wasm + manifest bertanda tangan yang sama dengan
// halaman. Verifikasi fail-closed: tanda tangan -> hash seed/arsip ->
// compile -> hash hasil; binary hanya ditulis bila semua cocok.
//
// Pakai:
//   velo-wasi channels
//   velo-wasi verify [--channel stable]
//   velo-wasi build [--channel stable] [--target linux_x64] [--out path]
//                    [--from-archive source-prev.tar.gz]   (jalur delta)
//   velo-wasi run -- <args compiler...>   (seed langsung, mis. --version)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseTarGz } from './tar.mjs';
import { applyDelta, planDeltaChain } from './delta.mjs';
import { loadKeyring, verifyManifestWithKeyring } from './sign.mjs';

const { runWasm } = createRequire(import.meta.url)('./wasi-shim.js');
const here = path.dirname(fileURLToPath(import.meta.url));
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const keyring = loadKeyring();

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
function loadManifest(channel) {
  const rel = channel ? `channels/${channel}.json` : 'manifest.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(here, rel), 'utf8'));
  verifyManifestWithKeyring(manifest, keyring);
  return manifest;
}
function verifyBytes(label, bytes, entry) {
  if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
    throw new Error(`${label}: hash tidak cocok (fail-closed)`);
  }
}
function loadVerified(manifest, fromArchive) {
  const seed = fs.readFileSync(path.join(here, manifest.seed.file));
  verifyBytes('seed', seed, manifest.seed);
  let archive;
  if (fromArchive) {
    // Rantai multi-lompat: rencanakan dari hash arsip asal mengikuti
    // deltaChain bertanda tangan; tiap lompat diverifikasi sendiri.
    let current = fs.readFileSync(fromArchive);
    const plan = planDeltaChain(manifest.deltaChain, sha256(current), manifest.source.sha256);
    if (!plan) throw new Error('tidak ada jalur delta dari arsip asal; unduh arsip penuh (fail-closed)');
    for (const hop of plan) {
      const delta = fs.readFileSync(path.join(here, hop.file));
      verifyBytes('delta', delta, hop);
      current = applyDelta(current, delta).archive;
      console.log(`delta ${hop.fromVersion}->${hop.toVersion} diterapkan: ${hop.file} (${delta.length} B)`);
    }
    archive = current;
  } else {
    archive = fs.readFileSync(path.join(here, manifest.source.file));
  }
  verifyBytes('arsip source', archive, manifest.source);
  return { seed, archive };
}

const cmd = process.argv[2];
try {
  if (cmd === 'channels') {
    const idx = JSON.parse(fs.readFileSync(path.join(here, 'channels/index.json'), 'utf8'));
    for (const [name, c] of Object.entries(idx.channels)) {
      const m = loadManifest(name);
      console.log(`${name}: velocodex ${m.version} seed_min ${m.seedMin} tanda tangan OK`);
    }
  } else if (cmd === 'verify') {
    const manifest = loadManifest(arg('--channel', null));
    loadVerified(manifest, arg('--from-archive', null));
    console.log(`verify OK: velocodex ${manifest.version} kanal ${manifest.channel}, tanda tangan + hash seed/arsip cocok`);
  } else if (cmd === 'build') {
    const manifest = loadManifest(arg('--channel', 'stable'));
    const target = arg('--target', 'linux_x64');
    const entry = manifest.targets[target];
    if (!entry) throw new Error(`target tidak dikenal: ${target}`);
    const { seed, archive } = loadVerified(manifest, arg('--from-archive', null));
    const files = Object.fromEntries(parseTarGz(archive));
    const seedModule = await WebAssembly.compile(seed);
    const r = await runWasm(seedModule, {
      args: ['velocodex', 'build', 'selfhost/main.velo', '-t', target, '-o', target === 'windows_x64' ? 'out.exe' : 'out.bin'],
      env: { VELOCODEX_NO_CACHE: '1' }, files,
    });
    const out = r.getFile('out.bin') || r.getFile('out.exe') || r.getFile('out.bin.exe');
    if (r.exitCode !== 0 || !out) throw new Error(`compile gagal exit=${r.exitCode}: ${r.stderr}`);
    verifyBytes('binary hasil', out, entry);
    const outPath = arg('--out', path.join(process.cwd(), entry.file));
    fs.writeFileSync(outPath, out, { mode: 0o755 });
    console.log(`build OK: ${target} ${out.length} B sha256 ${entry.sha256.slice(0, 16)}… compile-seed ${r.timeMs.toFixed(0)} ms -> ${outPath}`);
    if (target === 'wasm32' && entry.sha256 === manifest.seed.sha256) {
      console.log('fixpoint: hasil wasm32 byte-identik dengan seed');
    }
  } else if (cmd === 'run') {
    const manifest = loadManifest(arg('--channel', 'stable'));
    const { seed } = loadVerified(manifest, null);
    const rest = process.argv.slice(process.argv.indexOf('--') + 1);
    const r = await runWasm(await WebAssembly.compile(seed), {
      args: ['velocodex', ...rest], env: { VELOCODEX_NO_CACHE: '1' },
    });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr);
    process.exit(r.exitCode);
  } else {
    console.error('pakai: velo-wasi channels|verify|build|run [--channel stable] [--target linux_x64] [--out path] [--from-archive prev.tar.gz]');
    process.exit(2);
  }
} catch (e) {
  console.error('GAGAL (fail-closed): ' + e.message);
  process.exit(1);
}
