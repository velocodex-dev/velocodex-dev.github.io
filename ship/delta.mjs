// Delta source antar-versi: tar.gz berisi file berubah/baru + .delta.json
// (daftar hapus, hash arsip asal & hasil). Apply fail-closed: hasil harus
// menghasilkan arsip penuh byte-identik dengan hash manifest tujuan,
// kalau tidak, pemanggil fallback ke unduhan arsip penuh.
import crypto from 'node:crypto';
import { createTar, createTarGz, parseTarGz } from './tar.mjs';

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

export function makeDelta(fromArchive, toArchive, fromVersion, toVersion) {
  const from = parseTarGz(fromArchive);
  const to = parseTarGz(toArchive);
  const changed = new Map();
  const deleted = [];
  for (const [name, data] of to) {
    const old = from.get(name);
    if (!old || !Buffer.from(old).equals(Buffer.from(data))) changed.set(name, data);
  }
  for (const name of from.keys()) if (!to.has(name)) deleted.push(name);
  const meta = {
    format: 1, fromVersion, toVersion,
    fromArchiveSha256: sha256(fromArchive),
    toArchiveSha256: sha256(toArchive),
    fromTarSha256: sha256(createTar(from)),
    toTarSha256: sha256(createTar(to)),
    changed: [...changed.keys()].sort(), deleted: deleted.sort(),
  };
  changed.set('.delta.json', Buffer.from(JSON.stringify(meta, null, 2) + '\n'));
  const delta = createTarGz(changed);
  return { delta, meta };
}

export function applyDelta(fromArchive, delta) {
  const files = parseTarGz(fromArchive);
  const deltaFiles = parseTarGz(delta);
  const metaRaw = deltaFiles.get('.delta.json');
  if (!metaRaw) throw new Error('delta tanpa .delta.json (fail-closed)');
  const meta = JSON.parse(Buffer.from(metaRaw).toString('utf8'));
  if (sha256(fromArchive) !== meta.fromArchiveSha256) {
    throw new Error('delta: hash arsip asal tidak cocok (fail-closed)');
  }
  for (const name of meta.deleted) files.delete(name);
  for (const name of meta.changed) {
    const data = deltaFiles.get(name);
    if (!data) throw new Error(`delta: file berubah hilang ${name} (fail-closed)`);
    files.set(name, data);
  }
  // Hash tar mentah yang menentukan: byte gzip bergantung kompresor
  // (Node gzip-9 vs CompressionStream browser beda), isi tar tidak.
  if (meta.toTarSha256 && sha256(createTar(files)) !== meta.toTarSha256) {
    throw new Error('delta: hash tar hasil tidak cocok (fail-closed, fallback arsip penuh)');
  }
  const result = createTarGz(files);
  if (!meta.toTarSha256 && sha256(result) !== meta.toArchiveSha256) {
    throw new Error('delta: hash arsip hasil tidak cocok (fail-closed, fallback arsip penuh)');
  }
  return { archive: result, meta };
}

// Rantai multi-lompat: terapkan delta berurutan; tiap lompat fail-closed
// sendiri (hash asal + hash tar hasil), jadi urutan salah / lompat rusak
// ditolak di lompat itu. Hasil akhir wajib sama dengan arsip tujuan.
export function applyDeltaChain(fromArchive, deltaList) {
  let current = fromArchive;
  const hops = [];
  for (const delta of deltaList) {
    const applied = applyDelta(current, delta);
    hops.push(`${applied.meta.fromVersion}->${applied.meta.toVersion}`);
    current = applied.archive;
  }
  return { archive: current, hops };
}

// Rencanakan rantai dari hash arsip yang dimiliki pengguna ke arsip
// tujuan manifest, mengikuti deltaChain bertanda tangan. Mengembalikan
// daftar entri delta berurutan, [] bila sudah di tujuan, atau null bila
// tidak ada jalur (pemanggil fallback unduhan arsip penuh).
export function planDeltaChain(chain, fromArchiveSha256, toArchiveSha256) {
  if (fromArchiveSha256 === toArchiveSha256) return [];
  const byFrom = new Map((chain || []).map(e => [e.fromArchiveSha256, e]));
  const plan = [];
  const seen = new Set();
  let cur = fromArchiveSha256;
  while (cur !== toArchiveSha256) {
    const hop = byFrom.get(cur);
    if (!hop || seen.has(cur)) return null;
    seen.add(cur);
    plan.push(hop);
    cur = hop.toArchiveSha256;
  }
  return plan;
}
